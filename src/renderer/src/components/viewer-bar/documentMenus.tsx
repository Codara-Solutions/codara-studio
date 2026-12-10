import { ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { zoomPercent } from "../zoom/zoom-math";
import type { Chord } from "../../shortcuts/chord";
import { revealLabel } from "./fileMenus";
import { FolderIcon, Glyph, LinkIcon, SearchIcon, WholeSlideIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import { slidesMenuRows, type SlidesViewHandle } from "./slidesMenus";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menu of the paged documents: PDF, Word and slides. Each holds what
// these tabs could already do (the zoom steps, full screen, copy path, reveal
// and find) and, once the viewer hands up its document handle, its new row:
// Whole page, named Whole slide in a deck. A deck adds its own rows
// (slidesMenus.tsx) too.

export type DocumentKind = "pdf" | "docx" | "pptx";

export function documentKind(previewKind: string | null): DocumentKind | null {
  return previewKind === "pdf" || previewKind === "docx" || previewKind === "pptx" ? previewKind : null;
}

/** What a PDF, Word or slides viewer hands up for its own rows. */
export interface DocumentViewHandle {
  /** What the row fits: a page, or a deck's slide (Whole slide). */
  unit?: "page" | "slide";
  /** The zoom shows the whole page and follows the pane. */
  wholePage: boolean;
  /** Fits the whole page; when it already does, back to the width the file opened at. */
  toggleWholePage: () => void;
}

export interface DocumentMenuInput {
  /** The viewer's zoom, once the document has loaded and handed it up. */
  zoom: ViewerZoomHandle | null;
  /** The viewer's own rows, once it has loaded. */
  document?: DocumentViewHandle | null;
  /** A slides deck's own rows, once it has loaded. */
  slides?: SlidesViewHandle | null;
  fullscreen: boolean;
  /** Find's bound keys; none when the user unbound them. */
  findChord?: Chord;
  platform: string;
  run: {
    toggleFullscreen: () => void;
    copyPath: () => void;
    /** The tab's copy: the clipboard and View's Copied. */
    copyText: (text: string) => void;
    reveal: () => void;
    find: () => void;
  };
}

export function documentViewMenu(input: DocumentMenuInput): ViewMenuSpec {
  const { run, zoom, document: doc } = input;
  const view: MenuItemRow[] = [
    {
      id: "fullscreen",
      icon: input.fullscreen ? <ExitFullScreenIcon size={13} /> : <FullScreenIcon size={13} />,
      label: input.fullscreen ? "Leave full screen" : "Full screen",
      chord: input.fullscreen ? ESCAPE : undefined,
      onSelect: run.toggleFullscreen,
    },
  ];
  if (doc) {
    const slide = doc.unit === "slide";
    view.unshift({
      id: slide ? "whole-slide" : "whole-page",
      icon: slide ? <WholeSlideIcon /> : <WholePageIcon />,
      label: slide ? "Whole slide" : "Whole page",
      checked: doc.wholePage,
      onSelect: doc.toggleWholePage,
    });
  }
  const share: MenuItemRow[] = [
    { id: "copy-path", icon: <LinkIcon />, label: "Copy path", onSelect: run.copyPath },
    { id: "reveal", icon: <FolderIcon />, label: revealLabel(input.platform), onSelect: run.reveal },
  ];
  const slides = input.slides ? slidesMenuRows(input.slides, run.copyText) : null;
  if (slides) {
    // Above Whole slide: Slide strip, then Whole slide, then Full screen.
    view.unshift(...slides.view);
    share.unshift(...slides.share);
  }
  const tools: MenuItemRow[] = [
    { id: "find", icon: <SearchIcon />, label: "Find", chord: input.findChord, onSelect: run.find },
  ];
  return {
    zoom: zoom
      ? {
          text: zoomPercent(zoom.level),
          onZoomOut: () => zoom.apply("out"),
          onZoomIn: () => zoom.apply("in"),
          onReset: () => zoom.apply("reset"),
          focus: zoom.focus,
        }
      : null,
    view,
    extra: slides ? { title: "Present", rows: slides.present } : undefined,
    share,
    tools,
  };
}

/** A page inside the pane's corners. */
function WholePageIcon() {
  return (
    <Glyph>
      <rect x="4.5" y="3.5" width="5" height="7" rx="0.7" />
      <path d="M1.5 3.6 V1.5 H3.6 M10.4 1.5 H12.5 V3.6 M12.5 10.4 V12.5 H10.4 M3.6 12.5 H1.5 V10.4" />
    </Glyph>
  );
}
