import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { init } from "pptx-preview";
import FindBar from "../find/FindBar";
import { useDomFind } from "../find/useDomFind";
import { useViewerMemory } from "../viewerMemory";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishDocumentPager } from "../viewer-bar/documentPager";
import type { SlidesViewHandle } from "../viewer-bar/slidesMenus";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import type { EditorViewSlides } from "../../tabs/editorView";
import SlideShow from "./SlideShow";
import SlideStrip from "./SlideStrip";
import { deckText, moveSlide, slideFit, slideLines, SLIDE_SELECTOR, stripMove } from "./slides";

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
/** The scroller's padding: a fitted slide keeps it clear on each side. */
const PAD = { x: 24, y: 16 };
/** How long after a layout change the column still brings its slide back. */
const KEEP_SLIDE_MS = 400;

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
// The deck shows as one long column, or (Slide strip) as small slides beside
// one large one; Whole slide fits each slide in the pane, not only its width.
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
  const stageId = useId();
  const find = useDomFind({
    hostRef: findHostRef,
    contentRef: hostRef,
    scrollerRef: scrollRef,
    enabled: error === null,
    label: "Find in presentation",
  });

  // Slide strip, Whole slide and the slide picked ride on the tab, as the zoom does.
  const memory = useViewerMemory();
  const [view, setView] = useState<EditorViewSlides>(() => memory?.read()?.slides ?? {});
  const savedView = useRef(view);
  useEffect(() => {
    if (savedView.current === view) return;
    savedView.current = view;
    memory?.save({ slides: view });
  }, [memory, view]);
  const whole = view.whole ?? false;
  const [presenting, setPresenting] = useState<number | null>(null);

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

  const { zoom, apply, focus, stopScrollRestore } = useViewerZoom({
    rootRef,
    scrollerRef: scrollRef,
    contentRef: hostRef,
    min: 0.5,
    max: 3,
    enabled: error === null,
  });
  usePublishViewerControl(
    "zoom",
    useMemo(() => (error === null ? { level: zoom, apply, focus } : undefined), [error, zoom, apply, focus]),
  );

  const ready = !loading && error === null && slideCount > 0;
  const stripOn = view.strip ?? false;
  const strip = stripOn && ready;
  const current = Math.min(Math.max(1, view.slide ?? 1), Math.max(1, slideCount));
  const fitScale = pane.width > 0 ? slideFit(pane, { width: BASE_WIDTH, height: slideHeight }, PAD, whole) : 1;

  const pickSlide = useCallback((slide: number) => {
    setView((prev) => (prev.slide === slide ? prev : { ...prev, slide }));
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);
  const pick = useMemo(
    () =>
      strip
        ? { current, count: slideCount, go: (slide: number) => pickSlide(Math.min(slideCount, Math.max(1, slide))) }
        : null,
    [strip, current, slideCount, pickSlide],
  );
  const column = usePublishDocumentPager({
    scrollerRef: scrollRef,
    selector: SLIDE_SELECTOR,
    unit: "slide",
    ready: ready && !strip,
    layout: zoom * fitScale,
    stopScrollRestore,
    pick,
  });

  // A change of layout moves the slide being read: the column scrolls back to
  // it once the pane has its new size (the strip leaving widens the pane a
  // frame later), unless someone scrolls first.
  const keepSlide = useRef<number | null>(null);
  const columnRef = useRef(column);
  columnRef.current = column;
  useLayoutEffect(() => {
    const slide = keepSlide.current;
    if (slide === null || strip || !ready) return;
    const frame = requestAnimationFrame(() => columnRef.current.go(slide));
    const settled = window.setTimeout(() => {
      keepSlide.current = null;
    }, KEEP_SLIDE_MS);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settled);
    };
  }, [strip, ready, fitScale]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const release = () => {
      keepSlide.current = null;
    };
    root.addEventListener("wheel", release, { capture: true, passive: true });
    root.addEventListener("pointerdown", release, true);
    root.addEventListener("keydown", release, true);
    return () => {
      root.removeEventListener("wheel", release, true);
      root.removeEventListener("pointerdown", release, true);
      root.removeEventListener("keydown", release, true);
    };
  }, []);

  const showing = useRef<number>(1);
  showing.current = strip ? current : column.current || 1;
  const handle = useMemo<SlidesViewHandle | undefined>(() => {
    if (!ready) return undefined;
    return {
      strip: stripOn,
      whole,
      toggleStrip: () => {
        const slide = showing.current;
        keepSlide.current = stripOn ? slide : null;
        setView((prev) => ({ ...prev, strip: !stripOn, slide }));
      },
      toggleWhole: () => {
        keepSlide.current = stripOn ? null : showing.current;
        setView((prev) => ({ ...prev, whole: !(prev.whole ?? false) }));
      },
      presentFromStart: () => setPresenting(1),
      copyText: async () => {
        const slides = Array.from(hostRef.current?.querySelectorAll(SLIDE_SELECTOR) ?? [], slideLines);
        try {
          await navigator.clipboard.writeText(deckText(slides));
          return true;
        } catch {
          return false;
        }
      },
    };
  }, [ready, stripOn, whole]);
  usePublishViewerControl("slides", handle);

  const leaveShow = useCallback(
    (slide: number) => {
      setPresenting(null);
      // Back where the show ended, in the layout it left.
      if (stripOn) pickSlide(slide);
      else columnRef.current.go(slide);
      scrollRef.current?.focus({ preventScroll: true });
    },
    [stripOn, pickSlide],
  );

  // F5 is the deck's own key: bound here, it only runs while focus is in this
  // tab's slides, never in a terminal, an editor or the browser pane. In the
  // strip the arrows, Page Up and Down, Home and End pick the slide.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!ready || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key === "F5") {
      event.preventDefault();
      setPresenting(1);
      return;
    }
    if (!strip) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true'], .codara-find")) return;
    const move = stripMove(event.key);
    if (!move) return;
    event.preventDefault();
    pickSlide(moveSlide(current, move, slideCount));
  };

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
    <div
      ref={rootRef}
      style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
      onKeyDown={onKeyDown}
    >
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown} style={{ flexDirection: "row" }}>
        {loading && <div style={loadingStyle}>Loading presentation…</div>}
        {strip && (
          <SlideStrip
            sourceRef={hostRef}
            baseWidth={BASE_WIDTH}
            slideHeight={slideHeight}
            count={slideCount}
            current={current}
            onPick={pickSlide}
          />
        )}
        {/* In the strip, the large slide is the deck's own drawing with the
            others hidden, so Find and the zoom work on it unchanged. */}
        {strip && (
          <style>{`[data-slide-stage="${stageId}"] ${SLIDE_SELECTOR}:not(.pptx-preview-slide-wrapper-${current - 1}) { display: none; }
[data-slide-stage="${stageId}"] ${SLIDE_SELECTOR} { margin: 0 auto !important; }`}</style>
        )}
        <div
          ref={scrollRef}
          className="codara-find-scroller"
          data-slide-stage={stageId}
          // Focusable so a click inside makes Ctrl+F find in this deck.
          tabIndex={-1}
          onPointerEnter={recoverCharts}
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            overflow: "auto",
            padding: `${PAD.y}px ${PAD.x}px`,
            background: "var(--bg)",
          }}
        >
          <div style={{ width: BASE_WIDTH, margin: "0 auto", zoom: fitScale * zoom }}>
            <div ref={hostRef} />
          </div>
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
      {presenting !== null && ready && (
        <SlideShow
          sourceRef={hostRef}
          baseWidth={BASE_WIDTH}
          slideHeight={slideHeight}
          count={slideCount}
          start={presenting}
          onLeave={leaveShow}
        />
      )}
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
