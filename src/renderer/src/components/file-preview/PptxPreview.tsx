import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { init } from "pptx-preview";
import FindBar from "../find/FindBar";
import { useDomFind } from "../find/useDomFind";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishDocumentPager, usePublishDocumentRows } from "../viewer-bar/documentPager";
import type { SlidesViewHandle } from "../viewer-bar/slidesMenus";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { deckText, slideFit, slideLines, SLIDE_SELECTOR } from "./slides";

interface Props {
  path: string;
  // Bumps when the file changes on disk — triggers a re-render.
  mtimeMs: number;
}

// Width every slide is rendered at, in CSS px. pptx-preview scales a deck to
// exactly `viewPort.width` (scale = viewPort.width / deck width) and bakes the
// result into inline pixel geometry, so re-fitting to the pane would mean
// re-parsing the whole OOXML package. Rendering once at a fixed width and
// scaling the result with CSS `zoom` (same trick as DocxPreview) keeps pane
// resizes and zoom clicks free of a re-parse.
const BASE_WIDTH = 1280;
/** The scroller's padding: the fits keep it clear on each side. */
const PAD = { x: 24, y: 16 };

// pptx-preview's "destroy" event bus is MODULE-global and preview() emits on it
// before every render, disposing the echarts instances behind EVERY mounted
// deck's charts — not just its own. Two decks at once is ordinary once a
// preview can be docked beside a terminal, so:
//   - unmount only emits destroy() when it is the last deck (otherwise closing
//     one deck blanks the charts of the one left open), and
//   - a deck whose charts were disposed by someone else's render re-renders
//     itself the next time the pointer enters it. Recovery is deliberately
//     lazy: eagerly re-rendering both decks would ping-pong forever, since each
//     recovery render disposes the other deck's charts again.
let liveDecks = 0;
let renderGeneration = 0;

// The slide field, zoom and menu are on the tab's bar (viewer-bar/DocumentBar.tsx).
// Whole slide is the zoom's Whole page, as in a PDF: each slide fits the pane,
// not only its width.
export default function PptxPreview({ path, mtimeMs }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [slideCount, setSlideCount] = useState(0);
  // The drawn height of one slide at BASE_WIDTH, from the deck's own size.
  const [slideHeight, setSlideHeight] = useState(BASE_WIDTH * 0.5625);
  const [pane, setPane] = useState({ width: 0, height: 0 });
  // Bumped to force the render effect to re-run when this deck's charts were
  // disposed by another deck's render.
  const [recoverNonce, setRecoverNonce] = useState(0);
  const renderedGeneration = useRef(0);
  const findHostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const find = useDomFind({
    hostRef: findHostRef,
    contentRef: hostRef,
    scrollerRef: scrollRef,
    enabled: error === null,
    label: "Find in presentation",
  });

  useEffect(() => {
    liveDecks += 1;
    return () => {
      liveDecks -= 1;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const host = hostRef.current;
    if (!host) return;
    setLoading(true);
    setError(null);
    // A recovery re-render rebuilds identical DOM, so the scroll offset is
    // still meaningful — restore it rather than snapping the user to slide 1.
    const scrollTop = scrollRef.current?.scrollTop ?? 0;
    let previewer: ReturnType<typeof init> | null = null;
    void (async () => {
      try {
        const bytes = await window.spark.fs.readFileBytes(path);
        if (cancelled) return;
        // JSZip needs the exact bytes: hand over the underlying buffer when the
        // view already spans it, and only copy when it does not.
        const buffer =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? (bytes.buffer as ArrayBuffer)
            : (bytes.slice().buffer as ArrayBuffer);
        host.replaceChildren();
        previewer = init(host, { width: BASE_WIDTH, mode: "list" });
        await previewer.preview(buffer);
        if (cancelled) return;
        renderGeneration += 1;
        renderedGeneration.current = renderGeneration;
        // pptx-preview writes each slide's size inline, in px at BASE_WIDTH.
        const drawn = parseFloat(host.querySelector<HTMLElement>(SLIDE_SELECTOR)?.style.height ?? "");
        if (drawn > 0) setSlideHeight(drawn);
        setSlideCount(previewer.slideCount);
        if (scrollRef.current && scrollTop > 0) scrollRef.current.scrollTop = scrollTop;
      } catch (e: unknown) {
        if (!cancelled) setError((e as Error)?.message ?? String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      // Only the last deck standing may fire the global destroy (see above).
      if (previewer && liveDecks <= 1) previewer.destroy();
    };
  }, [path, mtimeMs, recoverNonce]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setPane({ width: el.clientWidth, height: el.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // Charts are the only thing a foreign render can break. echarts stamps its
  // host element with `_echarts_instance_` (it renders slides charts as SVG,
  // not canvas), so a deck holding no charts marks itself current and never
  // pays for a re-render.
  const recoverCharts = useCallback(() => {
    if (renderGeneration <= renderedGeneration.current) return;
    if (!hostRef.current?.querySelector("[_echarts_instance_]")) {
      renderedGeneration.current = renderGeneration;
      return;
    }
    setRecoverNonce((n) => n + 1);
  }, []);

  // 1 is the slide's width fitted to the pane; Whole slide fits all of it,
  // once the deck has drawn a slide and so given its height.
  const drawn = slideCount > 0;
  const fit = slideFit(pane, { width: BASE_WIDTH, height: drawn ? slideHeight : 0 }, PAD);
  const viewerZoom = useViewerZoom({
    rootRef,
    scrollerRef: scrollRef,
    contentRef: hostRef,
    // A slide in a narrow, short pane fits below 50%; zooming out stops there.
    min: Math.min(0.5, fit.whole ?? 0.5),
    max: 3,
    pageZoom: fit.whole,
    // The saved scroll comes back once there are slides to scroll: a deck
    // still parsing has none, and the restore would give up before it ends.
    enabled: error === null && drawn,
  });
  const { zoom, apply, focus, stopScrollRestore } = viewerZoom;
  usePublishViewerControl(
    "zoom",
    useMemo(() => (error === null ? { level: zoom, apply, focus } : undefined), [error, zoom, apply, focus]),
  );

  const ready = !loading && error === null && slideCount > 0;
  const pager = usePublishDocumentPager({
    scrollerRef: scrollRef,
    selector: SLIDE_SELECTOR,
    unit: "slide",
    ready,
    layout: zoom * fit.scale,
    stopScrollRestore,
  });
  usePublishDocumentRows({ ready: ready && fit.whole !== undefined, zoom: viewerZoom, pager, unit: "slide" });

  const handle = useMemo<SlidesViewHandle | undefined>(
    () =>
      ready
        ? { text: () => deckText(Array.from(hostRef.current?.querySelectorAll(SLIDE_SELECTOR) ?? [], slideLines)) }
        : undefined,
    [ready],
  );
  usePublishViewerControl("slides", handle);

  if (error) {
    return (
      <div style={{ margin: "auto", textAlign: "center", color: "var(--muted)", fontSize: 12 }}>
        <div className="spark-eyebrow" style={{ marginBottom: 6, color: "var(--danger)" }}>
          Presentation error
        </div>
        {error}
      </div>
    );
  }

  return (
    <div ref={rootRef} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown}>
        {loading && <div style={loadingStyle}>Loading presentation…</div>}
        <div
          ref={scrollRef}
          className="codara-find-scroller"
          // Focusable so a click inside makes Ctrl+F find in this deck.
          tabIndex={-1}
          onPointerEnter={recoverCharts}
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: `${PAD.y}px ${PAD.x}px`,
            background: "var(--bg)",
          }}
        >
          <div style={{ width: BASE_WIDTH, margin: "0 auto", zoom: fit.scale * zoom }}>
            <div ref={hostRef} />
          </div>
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
    </div>
  );
}

// Over the scroller, which stays mounted: pptx-preview draws into it.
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
