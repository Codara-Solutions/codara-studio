import { ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { zoomPercent } from "../zoom/zoom-math";
import type { Chord } from "../../shortcuts/chord";
import { revealLabel } from "./fileMenus";
import { FolderIcon, LinkIcon, SearchIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menu of the paged documents: PDF, Word and slides. Each holds only
// what these tabs could already do (the design page's EXISTS rows): the zoom
// steps, full screen, copy path, reveal and find. Whole page, Whole slide and
// the Present section are new actions and come with their own change.

export type DocumentKind = "pdf" | "docx" | "pptx";

export function documentKind(previewKind: string | null): DocumentKind | null {
  return previewKind === "pdf" || previewKind === "docx" || previewKind === "pptx" ? previewKind : null;
}

export interface DocumentMenuInput {
  /** The viewer's zoom, once the document has loaded and handed it up. */
  zoom: ViewerZoomHandle | null;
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
    share,
    tools,
  };
}
