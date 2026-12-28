import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { init } from "pptx-preview";
import FindBar from "../find/FindBar";
import { isShown } from "../find/find-router";
import { useDomFind } from "../find/useDomFind";
import { DocumentFindContext } from "../find/useFindSession";
import { useViewerMemory } from "../viewerMemory";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishDocumentPager, usePublishDocumentRows } from "../viewer-bar/documentPager";
import { PRESENT_CHORD, shownPresentChord, type SlidesViewHandle } from "../viewer-bar/slidesMenus";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { useBindingTable } from "../../shortcuts/BindingTableContext";
import { chordMatches } from "../../shortcuts/chord";
import type { EditorViewSlides } from "../../tabs/editorView";
import FileNotice from "./FileNotice";
import { repairDeck } from "./pptxRepair";
import SlideShow from "./SlideShow";
import SlideStrip from "./SlideStrip";
import { deckText, moveSlide, slideFit, slideLines, slideOf, SLIDE_SELECTOR, stripMove } from "./slides";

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
// The deck shows as one long column, or (Slide strip) as small slides beside
// one large one. Whole slide is the zoom's Whole page, as in a PDF: each slide
// fits the pane, not only its width.
export default function PptxPreview({ path, mtimeMs }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  // A failure belongs to the file as it was when it failed: the error view
  // has no host to draw into, so the next version of the file must render
  // the deck's tree (and its host) before the read below runs again.
  const [failure, setFailure] = useState<{ message: string; mtimeMs: number } | null>(null);
  const error = failure !== null && failure.mtimeMs === mtimeMs ? failure.message : null;
  const [slideCount, setSlideCount] = useState(0);
  // Bumps each time the deck has drawn, so a show redraws its slide from it.
  const [drawing, setDrawing] = useState(0);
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
  // Slide strip and the slide picked ride on the tab, as the zoom does
  // (Whole slide rides on the zoom itself).
  const memory = useViewerMemory();
  const [view, setView] = useState<EditorViewSlides>(() => memory?.read()?.slides ?? {});
  const savedView = useRef(view);
  useEffect(() => {
    if (savedView.current === view) return;
    savedView.current = view;
    memory?.save({ slides: view });
  }, [memory, view]);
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
    setFailure(null);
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
        const deck = await repairDeck(buffer).catch(() => buffer);
        if (cancelled) return;
        // A recovery re-render rebuilds identical DOM, so the scroll offset is
        // still meaningful — restore it rather than snapping the user to slide 1.
        // Taken now, not when the read began: a show may have moved the deck since.
        const scrollTop = scrollRef.current?.scrollTop ?? 0;
        host.replaceChildren();
        previewer = init(host, { width: BASE_WIDTH, mode: "list" });
        await previewer.preview(deck);
        if (cancelled) return;
        renderGeneration += 1;
        renderedGeneration.current = renderGeneration;
        // pptx-preview writes each slide's size inline, in px at BASE_WIDTH.
        const drawn = parseFloat(host.querySelector<HTMLElement>(SLIDE_SELECTOR)?.style.height ?? "");
        if (drawn > 0) setSlideHeight(drawn);
        setSlideCount(previewer.slideCount);
        // A deck with no slides has no show, and a later fix does not bring one back.
        if (previewer.slideCount === 0) setPresenting(null);
        setDrawing((n) => n + 1);
        if (scrollRef.current && scrollTop > 0) scrollRef.current.scrollTop = scrollTop;
      } catch (e: unknown) {
        if (cancelled) return;
        setFailure({ message: (e as Error)?.message ?? String(e), mtimeMs });
        // A deck that no longer draws has no show; a fixed file does not bring one back.
        setPresenting(null);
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

  const measurePane = useCallback(() => {
    const el = scrollRef.current;
    if (el) setPane({ width: el.clientWidth, height: el.clientHeight });
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(measurePane);
    ro.observe(el);
    measurePane();
    return () => ro.disconnect();
  }, [measurePane]);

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
  const stripOn = view.strip ?? false;
  const strip = stripOn && ready;
  const current = Math.min(Math.max(1, view.slide ?? 1), Math.max(1, slideCount));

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

  // In the strip only the slide picked is drawn: a match on another slide
  // picks that one, and Find scrolls to the match once it is drawn.
  const stripAt = useRef({ strip, current });
  stripAt.current = { strip, current };
  const afterPick = useRef<(() => void) | null>(null);
  const showMatch = useCallback(
    (range: Range, reveal: () => void) => {
      const slide = stripAt.current.strip ? slideOf(range.startContainer) : null;
      if (slide === null || slide === stripAt.current.current) return false;
      afterPick.current = reveal;
      pickSlide(slide);
      return true;
    },
    [pickSlide],
  );
  useLayoutEffect(() => {
    const reveal = afterPick.current;
    afterPick.current = null;
    reveal?.();
  }, [current]);
  const find = useDomFind({
    hostRef: findHostRef,
    contentRef: hostRef,
    scrollerRef: scrollRef,
    enabled: error === null,
    label: "Find in presentation",
    showMatch,
  });
  const pager = usePublishDocumentPager({
    scrollerRef: scrollRef,
    selector: SLIDE_SELECTOR,
    unit: "slide",
    ready: ready && !strip,
    layout: zoom * fit.scale,
    stopScrollRestore,
    pick,
  });

  // Leaving the strip: the slide picked, until the column shows it.
  const leaving = useRef<number | null>(null);
  // In the strip Whole slide shows the slide picked; leaving it, the slide
  // picked is the one the column shows next.
  const pagerRef = useRef(pager);
  pagerRef.current = pager;
  const rowsPager = strip ? { page: current, go: pickSlide } : { page: leaving.current ?? pager.page, go: pager.go };
  usePublishDocumentRows({ ready: ready && fit.whole !== undefined, zoom: viewerZoom, pager: rowsPager, unit: "slide" });

  // The strip gone, the pane is wider: measured now, so the slides take their
  // new size before the next frame, which then shows the slide picked.
  useLayoutEffect(() => {
    const slide = leaving.current;
    if (strip || slide === null) return;
    measurePane();
    requestAnimationFrame(() => {
      leaving.current = null;
      pagerRef.current.go(slide);
    });
  }, [strip, measurePane]);

  const presentChord = shownPresentChord(useBindingTable());
  const showing = useRef<number>(1);
  showing.current = strip ? current : pager.page || 1;
  const handle = useMemo<SlidesViewHandle | undefined>(() => {
    if (!ready) return undefined;
    return {
      strip: stripOn,
      toggleStrip: () => {
        const slide = showing.current;
        if (stripOn) leaving.current = slide;
        // The large slide opens at its top, not where the column was.
        else if (scrollRef.current) scrollRef.current.scrollTop = 0;
        setView((prev) => ({ ...prev, strip: !stripOn, slide }));
      },
      presentChord,
      presentFromStart: () => showSlideRef.current(1),
      text: () => deckText(Array.from(hostRef.current?.querySelectorAll(SLIDE_SELECTOR) ?? [], slideLines)),
    };
  }, [ready, stripOn, presentChord]);
  usePublishViewerControl("slides", handle);

  // The deck follows the show, in the layout it was in: whatever ends the
  // show (Escape, the tab hidden, a workspace switch that unmounts the deck)
  // leaves it on the slide shown. A reload keeps the show on screen, on the
  // slide it shows, so Escape still ends it while the file is read again.
  const showSlide = useCallback(
    (slide: number) => {
      setPresenting(slide);
      if (stripOn) pickSlide(slide);
      else pager.go(slide);
    },
    [stripOn, pickSlide, pager.go],
  );
  const showSlideRef = useRef(showSlide);
  showSlideRef.current = showSlide;
  // The deck drawn again during a show goes to the show's slide: a move made
  // while the file was read (or while the deck was drawing) is kept when the
  // show ends. The strip already keeps it in the slide picked.
  const presentingRef = useRef(presenting);
  presentingRef.current = presenting;
  useEffect(() => {
    const slide = presentingRef.current;
    if (slide === null || stripOn || slideCount === 0) return;
    pagerRef.current.go(Math.min(slide, slideCount));
    // Only a new drawing moves the deck; the show's own moves call go themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawing]);
  const leaveShow = useCallback((focusDeck = true) => {
    setPresenting(null);
    // Focus comes back only to a deck still on screen, never to a hidden tab's.
    if (focusDeck && isShown(rootRef.current)) scrollRef.current?.focus({ preventScroll: true });
  }, []);
  // A tab no longer in front (Ctrl+Tab, a file an agent opens) ends its show.
  const { active } = useContext(DocumentFindContext);
  useEffect(() => {
    if (!active) leaveShow();
  }, [active, leaveShow]);

  // F5 is the deck's own key: bound here, it only runs while focus is in this
  // tab's slides, never in a terminal, an editor or the browser pane. In the
  // strip the arrows, Page Up and Down, Home and End pick the slide.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!ready) return;
    if (chordMatches(PRESENT_CHORD, event.nativeEvent)) {
      event.preventDefault();
      showSlide(1);
      return;
    }
    if (!strip || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true'], .codara-find")) return;
    const move = stripMove(event.key);
    if (!move) return;
    event.preventDefault();
    pickSlide(moveSlide(current, move, slideCount));
  };

  if (error) {
    return <FileNotice path={path} title="This presentation can't be shown" detail="The file may be damaged or not a real .pptx." />;
  }

  return (
    <div
      ref={rootRef}
      style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
      onKeyDown={onKeyDown}
    >
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown} style={{ flexDirection: "row" }}>
        {loading && <div style={loadingStyle}>Loading presentation…</div>}
        {!loading && slideCount === 0 && <div style={loadingStyle}>This presentation has no slides.</div>}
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
          <div style={{ width: BASE_WIDTH, margin: "0 auto", zoom: fit.scale * zoom }}>
            <div ref={hostRef} />
          </div>
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
      {presenting !== null && slideCount > 0 && (
        <SlideShow
          sourceRef={hostRef}
          baseWidth={BASE_WIDTH}
          slideHeight={slideHeight}
          count={slideCount}
          slide={Math.min(presenting, slideCount)}
          drawing={drawing}
          onMove={showSlide}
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
