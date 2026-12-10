import { ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { zoomPercent } from "../zoom/zoom-math";
import type { Chord } from "../../shortcuts/chord";
import { revealLabel } from "./fileMenus";
import { FolderIcon, LinkIcon, SearchIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import { slidesMenuRows, type SlidesViewHandle } from "./slidesMenus";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menu of the paged documents: PDF, Word and slides. Each holds only
// what these tabs could already do (the design page's EXISTS rows): the zoom
// steps, full screen, copy path, reveal and find. A slides tab adds its own
// rows (slidesMenus.tsx) once its deck hands them up.

export type DocumentKind = "pdf" | "docx" | "pptx";

export function documentKind(previewKind: string | null): DocumentKind | null {
  return previewKind === "pdf" || previewKind === "docx" || previewKind === "pptx" ? previewKind : null;
}

export interface DocumentMenuInput {
  /** The viewer's zoom, once the document has loaded and handed it up. */
  zoom: ViewerZoomHandle | null;
  /** A slides deck's own rows, once it has loaded. */
  slides?: SlidesViewHandle | null;
  /** Says "Copied" on View after a row copied something. */
  onCopied?: () => void;
  fullscreen: boolean;
  /** Find's bound keys; none when the user unbound them. */
  findChord?: Chord;
  platform: string;
  run: {
    toggleFullscreen: () => void;
    copyPath: () => void;
    reveal: () => void;
    find: () => void;
  };
}

export function documentViewMenu(input: DocumentMenuInput): ViewMenuSpec {
  const { run, zoom } = input;
  const view: MenuItemRow[] = [
    {
      id: "fullscreen",
      icon: input.fullscreen ? <ExitFullScreenIcon size={13} /> : <FullScreenIcon size={13} />,
      label: input.fullscreen ? "Leave full screen" : "Full screen",
      chord: input.fullscreen ? ESCAPE : undefined,
      onSelect: run.toggleFullscreen,
    },
  ];
  const share: MenuItemRow[] = [
    { id: "copy-path", icon: <LinkIcon />, label: "Copy path", onSelect: run.copyPath },
    { id: "reveal", icon: <FolderIcon />, label: revealLabel(input.platform), onSelect: run.reveal },
  ];
  const slides = input.slides ? slidesMenuRows(input.slides, input.onCopied ?? (() => {})) : null;
  if (slides) {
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
