import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { renderAsync } from "docx-preview";
import FindBar from "../find/FindBar";
import { useDomFind } from "../find/useDomFind";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishDocumentPager, usePublishDocumentRows } from "../viewer-bar/documentPager";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { docxText, readDocxParts } from "./documentText";

// The scroller's padding, both sides together: Whole page leaves it free,
// and docx-preview's wrapper adds its own 30 px (zoomed) above the first page.
const PAD_X = 48;
const PAD_Y = 32;
const WRAPPER_TOP = 30;
const MAX_ZOOM = 3;

interface Props {
  path: string;
  // Bumps when the file changes on disk — triggers a re-render.
  mtimeMs: number;
}

// Word-document viewer. docx-preview renders the OOXML package straight into
// a host <div> as real DOM (one element tree per page, incl. headers/footers),
// so — unlike the pdf.js viewer — there's no canvas and no incremental
// per-page render: `renderAsync` builds the whole document once. Zoom uses
// the CSS `zoom` property (Chromium-only, fine since this is Electron) rather
// than `transform: scale`, so the scroll container's layout height tracks the
// zoomed size instead of reserving the unscaled box. Its page field, zoom and
// menu are on the tab's bar (viewer-bar/DocumentBar.tsx).
export default function DocxPreview({ path, mtimeMs }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  // A failure belongs to the file as it was when it failed: the error view
  // has no host to draw into, so the next version of the file must render
  // the document's tree (and its host) before the read below runs again.
  const [failure, setFailure] = useState<{ message: string; mtimeMs: number } | null>(null);
  const error = failure !== null && failure.mtimeMs === mtimeMs ? failure.message : null;
  // Natural size of the first rendered page: its width centres the pages in
  // the scroller, and with the pane's size it gives Whole page's zoom.
  const [pageSize, setPageSize] = useState<{ w: number; h: number } | null>(null);
  const pageWidth = pageSize?.w ?? null;
  const [paneSize, setPaneSize] = useState<{ w: number; h: number } | null>(null);
  const zoomRef = useRef(1);
  const findHostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const find = useDomFind({
    hostRef: findHostRef,
    contentRef: hostRef,
    scrollerRef: scrollRef,
    enabled: error === null,
    label: "Find in document",
  });

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    setPageSize(null);
    const host = hostRef.current;
    if (host) host.replaceChildren();
    void (async () => {
      try {
        const bytes = await window.spark.fs.readFileBytes(path);
        if (cancelled || !host) return;
        const blob = new Blob([bytes.buffer as ArrayBuffer]);
        await renderAsync(blob, host, undefined, {
          inWrapper: true,
          // Embed media as data URLs instead of object URLs — simpler
          // lifecycle, no blob-URL leak to track across re-renders.
          useBase64URL: true,
          ignoreLastRenderedPageBreak: false,
        });
        if (cancelled) return;
        // The page is drawn inside the zoomed box (a zoom saved on the tab),
        // and its box on screen carries that zoom.
        const page = host.querySelector<HTMLElement>(".docx");
        const box = page?.getBoundingClientRect();
        setPageSize(
          box ? { w: box.width / zoomRef.current, h: box.height / zoomRef.current } : { w: host.scrollWidth, h: host.scrollHeight },
        );
      } catch (e: unknown) {
        if (!cancelled) setFailure({ message: (e as Error)?.message ?? String(e), mtimeMs });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, mtimeMs]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setPaneSize({ w: el.clientWidth, h: el.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [error]);

  // 1 is the page's own size; Whole page fits the first page in the pane.
  const pageZoom =
    pageSize && paneSize && paneSize.w > 0 && paneSize.h > 0 && pageSize.w > 0 && pageSize.h > 0
      ? Math.min(MAX_ZOOM, (paneSize.w - PAD_X) / pageSize.w, (paneSize.h - PAD_Y) / (pageSize.h + WRAPPER_TOP))
      : undefined;
  const viewerZoom = useViewerZoom({
    rootRef,
    scrollerRef: scrollRef,
    contentRef: hostRef,
    // A tall page in a short pane fits below 50%; zooming out stops there.
    min: Math.min(0.5, pageZoom ?? 0.5),
    max: MAX_ZOOM,
    pageZoom,
    enabled: error === null,
  });
  const { zoom, apply, focus, stopScrollRestore } = viewerZoom;
  zoomRef.current = zoom;
  usePublishViewerControl(
    "zoom",
    useMemo(() => (error === null ? { level: zoom, apply, focus } : undefined), [error, zoom, apply, focus]),
  );
  // docx-preview draws one <section class="docx"> per page.
  const pager = usePublishDocumentPager({
    scrollerRef: scrollRef,
    selector: "section.docx",
    unit: "page",
    ready: !loading && error === null,
    layout: zoom,
    stopScrollRestore,
  });
  // The copies read the package again rather than the drawn pages, which
  // carry headers, footers and list numbers only as styling. The file is read
  // from disk at each copy, so an open tab does not hold its bytes.
  const copyAs = useCallback(
    async (format: "markdown" | "text") => {
      const parse = (xml: string) => new DOMParser().parseFromString(xml, "application/xml");
      const parts = await readDocxParts(await window.spark.fs.readFileBytes(path), parse);
      return docxText(parts, parse, format);
    },
    [path],
  );
  const copyText = useCallback(() => copyAs("text"), [copyAs]);
  const copyMarkdown = useCallback(() => copyAs("markdown"), [copyAs]);
  usePublishDocumentRows({
    ready: !loading && error === null && pageZoom !== undefined,
    zoom: viewerZoom,
    pager,
    copyText,
    copyMarkdown,
  });

  if (error) {
    return (
      <div style={{ margin: "auto", textAlign: "center", color: "var(--muted)", fontSize: 12 }}>
        <div className="spark-eyebrow" style={{ marginBottom: 6, color: "var(--danger)" }}>
          Document error
        </div>
        {error}
      </div>
    );
  }

  return (
    <div ref={rootRef} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown}>
        {loading && <div style={loadingStyle}>Loading document…</div>}
        <div
          ref={scrollRef}
          className="codara-find-scroller"
          // Focusable so a click inside makes Ctrl+F find in this document.
          tabIndex={-1}
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: `${PAD_Y / 2}px ${PAD_X / 2}px`,
            background: "var(--bg)",
          }}
        >
          <div
            style={{
              width: pageWidth ?? undefined,
              margin: "0 auto",
              zoom,
            }}
          >
            <div ref={hostRef} />
          </div>
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
    </div>
  );
}

// Over the scroller, which stays mounted: docx-preview draws into it.
const loadingStyle: React.CSSProperties = {
  position: "absolute",
  top: 24,
  left: 0,
  right: 0,
  textAlign: "center",
  color: "var(--muted)",
  fontSize: 12,
  pointerEvents: "none",
};
