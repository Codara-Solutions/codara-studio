import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
// Legacy build required: the modern build assumes Uint8Array.prototype.toHex
// (Chromium 140+), but Electron 32 ships Chromium 128 — every document load
// died with "a.toHex is not a function" while computing the fingerprint.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
// Vite bundles the worker as a same-origin asset, so `script-src 'self'`
// (which worker-src falls back to) covers it — no CDN, no CSP exception.
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import FindBar from "../find/FindBar";
import { usePdfFind } from "./usePdfFind";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishDocumentPager, usePublishDocumentRows } from "../viewer-bar/documentPager";
import { useViewerMemory } from "../viewerMemory";
import { joinPages, pdfPageText } from "./documentText";
import FileNotice from "./FileNotice";
import PdfSidebar from "./PdfSidebar";
import { drawPageLinks, loadOutline, pdfAssets, readPageSizes, resolveDest, type OutlineItem, type PageSize, type PdfDest } from "./pdfParts";
import "./pdf-text-layer.css";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type PdfTextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;

interface Props {
  path: string;
  // Bumps when the file changes on disk — triggers a re-load.
  mtimeMs: number;
}

// The scroller's padding, both sides together: the fits leave it free.
const PAD_X = 48;
const PAD_Y = 32;
// CSS px per PDF point.
const PT = 96 / 72;
// The largest a page opens: past this a letter page in a wide pane shows a few
// lines at the size of a poster. Fit width goes on from it.
const MAX_OPEN_ZOOM = 1.2;
// A canvas past this many pixels fails to draw (a poster zoomed in): fewer
// pixels per CSS px instead.
const MAX_CANVAS_PIXELS = 2 ** 25;

// Scrollable, lazily-rendered pdf.js viewer. Document bytes arrive over IPC
// (fetch()/XHR cannot read file:// URLs from either the dev http origin or
// the packaged file origin); pages render to canvases only when scrolled
// near the viewport so 1000-page documents stay cheap. Each rendered page
// also gets pdf.js's text layer, which makes its text findable (Ctrl+F) and
// selectable. Its page field, zoom and menu are on the tab's bar
// (viewer-bar/DocumentBar.tsx).
export default function PdfPreview({ path, mtimeMs }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);
  const [ask, setAsk] = useState<{ wrong: boolean; answer: (password: string) => void } | null>(null);
  // Kept while the tab shows the file, so a reload does not ask again; never saved.
  const password = useRef<string>();
  const loaded = useRef<ReturnType<typeof pdfjs.getDocument> | null>(null);
  // Page 1 at scale 1: its width gives the fit-width base scale, and its size
  // stands in for every page not drawn yet, so a zoom keeps the page under
  // the pointer where it was.
  const [baseSize, setBaseSize] = useState<PageSize | null>(null);
  const [sizes, setSizes] = useState<PageSize[]>([]);
  const baseWidth = baseSize?.w ?? null;
  const [containerWidth, setContainerWidth] = useState(0);
  const [containerHeight, setContainerHeight] = useState(0);
  const findHostRef = useRef<HTMLDivElement>(null);

  // One text extraction per page, shared by find (which needs every page)
  // and the text layers (which need the pages on screen).
  const textCache = useRef<{ doc: PDFDocumentProxy | null; pages: Map<number, Promise<PdfTextContent>> }>({
    doc: null,
    pages: new Map(),
  });
  const getTextContent = useCallback(
    (pageNumber: number): Promise<PdfTextContent> => {
      if (!doc) return Promise.reject(new Error("No document"));
      if (textCache.current.doc !== doc) textCache.current = { doc, pages: new Map() };
      let content = textCache.current.pages.get(pageNumber);
      if (!content) {
        content = doc.getPage(pageNumber).then((page) => page.getTextContent());
        textCache.current.pages.set(pageNumber, content);
      }
      return content;
    },
    [doc],
  );
  const find = usePdfFind({ doc, hostRef: findHostRef, scrollerRef: containerRef, getTextContent });
  // 1 is the paper's own size, as print and Word have it. The file opens
  // fitted to the pane's width, up to MAX_OPEN_ZOOM; pdf.js repaints every
  // page on a change, so the wheel moves in steps.
  const widthZoom =
    baseSize && containerWidth > 0 ? Math.max(0.05, (containerWidth - PAD_X) / (baseSize.w * PT)) : undefined;
  const pageZoom =
    baseSize && widthZoom && containerHeight > 0
      ? Math.max(0.05, Math.min(widthZoom, (containerHeight - PAD_Y) / (baseSize.h * PT)))
      : undefined;
  const fitZoom = Math.min(MAX_OPEN_ZOOM, widthZoom ?? 1);
  const viewerZoom = useViewerZoom({
    rootRef,
    scrollerRef: containerRef,
    // A tall page in a small pane fits below 25%; zooming out stops there.
    min: Math.min(0.25, fitZoom, pageZoom ?? 1),
    max: Math.max(4, widthZoom ?? 1),
    wheel: "steps",
    fitZoom,
    widthZoom,
    pageZoom,
    enabled: doc !== null && baseWidth !== null,
  });
  const { zoom, stopScrollRestore } = viewerZoom;

  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<typeof pdfjs.getDocument> | null = null;
    setFailed(false);
    setAsk(null);
    void (async () => {
      try {
        const bytes = await window.spark.fs.readFileBytes(path);
        if (cancelled) return;
        // pdf.js takes ownership of the buffer it is handed: copy so the
        // IPC-delivered array stays untouched.
        task = pdfjs.getDocument({ data: new Uint8Array(bytes), password: password.current, ...pdfAssets(pdfWorkerUrl) });
        task.onPassword = (answer: (password: string) => void, reason: number) => {
          if (cancelled) return;
          setAsk({
            wrong: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD,
            answer: (typed) => {
              password.current = typed;
              answer(typed);
            },
          });
        };
        const pdf = await task.promise;
        const first = await pdf.getPage(1);
        if (cancelled) return;
        const { width: w, height: h } = first.getViewport({ scale: 1 });
        // The last version stays on screen, where it was scrolled, until the
        // new one can take its place.
        void loaded.current?.destroy().catch(() => undefined);
        loaded.current = task;
        setAsk(null);
        setSizes([]);
        setBaseSize({ w, h });
        setDoc(pdf);
        await readPageSizes(pdf, { w, h }, () => cancelled, setSizes);
      } catch {
        // A file being written again reads as broken until it is whole; its
        // next change cancels this wait.
        if (loaded.current && loaded.current !== task) await new Promise((done) => setTimeout(done, 1500));
        if (!cancelled && loaded.current !== task) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      // Destroying the loading task also destroys the document + worker.
      if (task && loaded.current !== task) void task.destroy().catch(() => undefined);
    };
  }, [path, mtimeMs]);
  useEffect(
    () => () => {
      void loaded.current?.destroy().catch(() => undefined);
      loaded.current = null;
    },
    [],
  );

  // The scroller mounts with the document (a loading message stands in until
  // then), so the observer attaches once there is one.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      setContainerWidth(el.clientWidth);
      setContainerHeight(el.clientHeight);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [doc, baseWidth, failed, ask]);

  const pager = usePublishDocumentPager({
    scrollerRef: containerRef,
    selector: "[data-pdf-page]",
    unit: "page",
    ready: doc !== null && containerWidth > 0,
    layout: zoom * containerWidth,
    stopScrollRestore,
  });
  const copyText = useCallback(async () => {
    if (!doc) return "";
    // One page after another, as Find reads them: a long PDF does not ask
    // pdf.js for every page at once.
    const pages: string[] = [];
    for (let page = 1; page <= doc.numPages; page++) {
      const content = await getTextContent(page);
      pages.push(pdfPageText(content.items as Array<{ str?: string; hasEOL?: boolean }>));
    }
    return joinPages(pages);
  }, [doc, getTextContent]);
  const memory = useViewerMemory();
  const [chapters, setChapters] = useState<OutlineItem[]>([]);
  const [sideShown, setSideShown] = useState(() => memory?.read()?.outline === true);
  useEffect(() => {
    let cancelled = false;
    setChapters([]);
    if (doc) void loadOutline(doc).then((items) => !cancelled && setChapters(items));
    return () => {
      cancelled = true;
    };
  }, [doc]);
  const hasSide = doc !== null && doc.numPages > 1;
  const side = useMemo(
    () =>
      hasSide
        ? {
            shown: sideShown,
            toggle: () => {
              setSideShown(!sideShown);
              memory?.save({ outline: !sideShown });
            },
          }
        : undefined,
    [hasSide, sideShown, memory],
  );
  usePublishDocumentRows({
    enabled: doc !== null && baseWidth !== null,
    ready: doc !== null && pageZoom !== undefined,
    zoom: viewerZoom,
    pager,
    copyText,
    side,
  });

  // A link inside the document, or a chapter: its page, at the height it names.
  const goTo = async (dest: PdfDest) => {
    const place = doc && (await resolveDest(doc, dest).catch(() => null));
    if (!place) return;
    pager.go(place.page);
    const page = containerRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${place.page}"]`);
    if (page && place.top > 0) containerRef.current!.scrollTop += place.top * page.offsetHeight;
  };

  if (ask) return <PasswordForm {...ask} />;
  if (failed) {
    return <FileNotice path={path} title="This PDF can't be shown" detail="The file may be damaged or not a real PDF." />;
  }
  if (!doc || !baseSize) {
    return <div style={{ margin: "auto", color: "var(--muted)", fontSize: 12 }}>Loading PDF…</div>;
  }

  const scale = zoom * PT;
  // A wider page among narrower ones is drawn smaller, to fill the pane as
  // page 1 may: it would otherwise push every page off centre.
  const widest = Math.max(baseSize.w, (containerWidth - PAD_X) / ((viewerZoom.fitsWidth ? zoom : fitZoom) * PT));

  return (
    <div ref={rootRef} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown} style={{ flexDirection: "row" }}>
        {sideShown && hasSide && (
          <PdfSidebar
            doc={doc}
            first={baseSize}
            sizes={sizes}
            current={pager.page}
            chapters={chapters}
            onPage={pager.go}
            onChapter={(dest) => void goTo(dest)}
          />
        )}
        <div
          ref={containerRef}
          className="codara-find-scroller"
          // Focusable so a click inside makes Ctrl+F find in this document.
          tabIndex={-1}
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            overflow: "auto",
            // The scrollbar comes with the pages: without its room kept, the
            // fit changes under the first ones and they are drawn twice.
            scrollbarGutter: "stable",
            padding: `${PAD_Y / 2}px ${PAD_X / 2}px`,
            display: "grid",
            gap: 16,
          }}
        >
          {/* Pages wait for the pane's width, so the first pages are not
              drawn once at a guessed size and again right after. */}
          {containerWidth > 0 &&
            Array.from({ length: doc.numPages }, (_, i) => (
              <PdfPage
                key={i + 1}
                doc={doc}
                pageNumber={i + 1}
                scale={scale}
                size={sizes[i] ?? baseSize}
                widest={widest}
                scrollerRef={containerRef}
                getTextContent={getTextContent}
                onTextLayer={find.onTextLayer}
                onLink={(dest) => void goTo(dest)}
              />
            ))}
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
    </div>
  );
}

// One page: a fixed-size placeholder that holds a drawn canvas, and the text
// layer over it, only while the page is near the viewport
// (IntersectionObserver on the scroller, 600px lookahead). A page that moves
// far off screen lets its canvas and text layer go, so a long document keeps
// only a few pages in memory. A zoom resizes every page at once (the last
// drawing stretched to fit) and redraws only the pages near the viewport once
// the zoom settles, into a new canvas that replaces the old one when done, so
// the page being read never goes blank and a burst of wheel steps costs one
// drawing per page on screen.
const REDRAW_DELAY_MS = 120;
const LOOKAHEAD = "600px";

function PdfPage({
  doc,
  pageNumber,
  scale,
  size,
  widest,
  scrollerRef,
  getTextContent,
  onTextLayer,
  onLink,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  /** At scale 1; page 1's until its own is read. */
  size: PageSize;
  /** The width at scale 1 that fills the pane. */
  widest: number;
  scrollerRef: RefObject<HTMLDivElement | null>;
  getTextContent: (pageNumber: number) => Promise<PdfTextContent>;
  onTextLayer: (pageNumber: number, divs: HTMLElement[] | null) => void;
  onLink: (dest: PdfDest) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(pageNumber <= 2);
  const linksRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  // The page's own size once drawn, which may be before `size` holds it.
  const [own, setOwn] = useState<{ doc: PDFDocumentProxy; size: PageSize } | null>(null);
  const unit = own?.doc === doc ? own.size : size;
  const pageScale = scale * Math.min(1, widest / unit.w);
  const [drawScale, setDrawScale] = useState(pageScale);
  // What the canvas on screen was drawn from; null when there is none.
  const drawn = useRef<{ doc: PDFDocumentProxy; scale: number } | null>(null);
  const draws = useRef(0);
  // Whether find holds this page's text layer. Kept across redraws, so a
  // redraw replaces the layer find sees instead of dropping it first.
  const reported = useRef(false);
  const textSource = useRef({ getTextContent, onTextLayer, onLink });
  textSource.current = { getTextContent, onTextLayer, onLink };

  useEffect(() => {
    if (pageScale === drawScale) return;
    const timer = window.setTimeout(() => setDrawScale(pageScale), REDRAW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pageScale, drawScale]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    // The scroller is the root so the lookahead applies to it: with the
    // window as root its clipping would ignore the margin.
    const io = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last) setNear(last.isIntersecting);
      },
      { root: scrollerRef.current, rootMargin: LOOKAHEAD },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [scrollerRef]);

  useEffect(
    () => () => {
      if (reported.current) textSource.current.onTextLayer(pageNumber, null);
      reported.current = false;
    },
    [pageNumber],
  );

  useEffect(() => {
    if (!near) {
      // Far off screen: free the canvas memory now rather than at garbage
      // collection, and drop the text layer (find reads text without it).
      const old = canvasHostRef.current?.firstElementChild;
      if (old instanceof HTMLCanvasElement) {
        old.width = 0;
        old.height = 0;
      }
      canvasHostRef.current?.replaceChildren();
      layerRef.current?.replaceChildren();
      linksRef.current?.replaceChildren();
      if (reported.current) textSource.current.onTextLayer(pageNumber, null);
      reported.current = false;
      drawn.current = null;
      return;
    }
    if (drawn.current?.doc === doc && drawn.current.scale === drawScale) return;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<unknown> } | null = null;
    let textLayer: InstanceType<typeof pdfjs.TextLayer> | null = null;
    void (async () => {
      try {
        const page: PDFPageProxy = await doc.getPage(pageNumber);
        if (cancelled) return;
        const one = page.getViewport({ scale: 1 });
        setOwn((prev) =>
          prev?.doc === doc && prev.size.w === one.width && prev.size.h === one.height
            ? prev
            : { doc, size: { w: one.width, h: one.height } },
        );
        const viewport = page.getViewport({ scale: drawScale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.cssText = "width:100%;height:100%;display:block";
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        renderTask = page.render({
          canvasContext: ctx,
          canvas,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        await renderTask.promise;
        renderTask = null;
        if (cancelled) return;
        const old = canvasHostRef.current?.firstElementChild;
        canvasHostRef.current?.replaceChildren(canvas);
        if (old instanceof HTMLCanvasElement) {
          old.width = 0;
          old.height = 0;
        }
        setFailed(false);
        draws.current += 1;
        // Lets tests check that a zoom redraws only the pages on screen.
        if (hostRef.current) hostRef.current.dataset.pdfDraws = String(draws.current);
        const layer = layerRef.current;
        if (!layer || !linksRef.current) return;
        void drawPageLinks(page, one, linksRef.current, (dest) => textSource.current.onLink(dest));
        const content = await textSource.current.getTextContent(pageNumber);
        if (cancelled) return;
        if (reported.current) textSource.current.onTextLayer(pageNumber, null);
        reported.current = false;
        layer.replaceChildren();
        textLayer = new pdfjs.TextLayer({ textContentSource: content, container: layer, viewport });
        await textLayer.render();
        if (cancelled) return;
        // Takes the end of a drag past the last line, which would otherwise
        // select back to the page's first.
        const end = document.createElement("div");
        end.className = "end-of-content";
        layer.append(end);
        drawn.current = { doc, scale: drawScale };
        reported.current = true;
        textSource.current.onTextLayer(pageNumber, textLayer.textDivs);
      } catch {
        // A cancelled render throws RenderingCancelled; the next one takes over.
        if (!cancelled && !canvasHostRef.current?.firstElementChild) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      // Stops pdf.js drawing into a canvas nobody will show.
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [near, doc, pageNumber, drawScale]);

  return (
    <div
      ref={hostRef}
      data-pdf-page={pageNumber}
      style={{
        position: "relative",
        // The text layer sizes its runs from these (see pdf-text-layer.css),
        // so it follows the zoom before the page is redrawn.
        ["--total-scale-factor" as string]: pageScale,
        ["--scale-round-x" as string]: "1px",
        ["--scale-round-y" as string]: "1px",
        justifySelf: "center",
        width: unit.w * pageScale,
        height: unit.h * pageScale,
        background: "#fff",
        borderRadius: 2,
        boxShadow: "0 2px 14px rgba(0,0,0,0.4)",
        overflow: "hidden",
      }}
    >
      <div ref={canvasHostRef} style={{ position: "absolute", inset: 0 }} />
      <div
        ref={layerRef}
        className="codara-pdf-text-layer"
        onPointerDown={(event) => {
          const layer = event.currentTarget;
          layer.classList.add("selecting");
          window.addEventListener("pointerup", () => layer.classList.remove("selecting"), { once: true });
        }}
      />
      <div ref={linksRef} className="codara-pdf-links" />
      {failed && <div className="codara-pdf-page-note">Page {pageNumber} can't be shown</div>}
    </div>
  );
}

function PasswordForm({ wrong, answer }: { wrong: boolean; answer: (password: string) => void }) {
  const [typed, setTyped] = useState("");
  return (
    <form
      style={{ margin: "auto", width: 260, display: "grid", gap: 10, textAlign: "center", color: "var(--muted)", fontSize: 12 }}
      onSubmit={(event) => {
        event.preventDefault();
        if (typed) answer(typed);
      }}
    >
      <div style={{ color: "var(--ink)", fontSize: 14, fontWeight: 600 }}>This PDF is locked</div>
      <input
        className="spark-input"
        type="password"
        aria-label="PDF password"
        placeholder="Password"
        autoFocus
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
      />
      {wrong && (
        <div role="alert" style={{ color: "var(--danger)" }}>
          Wrong password. Try again.
        </div>
      )}
      <button className="spark-btn is-primary" type="submit" disabled={!typed}>
        Open
      </button>
    </form>
  );
}
