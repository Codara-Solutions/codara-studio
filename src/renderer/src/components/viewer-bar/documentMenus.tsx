import { CopyIcon, ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import type { Chord } from "../../shortcuts/chord";
import { openInAppRow, revealLabel } from "./fileMenus";
import { FolderIcon, Glyph, LinkIcon, SearchIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import { slidesMenuRows, type SlidesViewHandle } from "./slidesMenus";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menu of the paged documents: PDF, Word and slides. Each holds what
// these tabs could already do (the zoom steps, full screen, copy path, reveal
// and find) and, once the viewer hands up its document handle, its new rows:
// Whole page (named Whole slide in a deck), Copy text and, for Word, Copy as
// Markdown. A deck adds its own rows (slidesMenus.tsx) too, its Copy text
// among them.

export type DocumentKind = "pdf" | "docx" | "pptx";

export function documentKind(previewKind: string | null): DocumentKind | null {
  return previewKind === "pdf" || previewKind === "docx" || previewKind === "pptx" ? previewKind : null;
}

/** What a PDF, Word or slides viewer hands up for its own rows. */
export interface DocumentViewHandle {
  /** A PDF's pages and chapters beside the document, which the bar's left end opens. */
  side?: { shown: boolean; toggle: () => void };
  /** The whole document's text; a deck has none here (its Copy text is in slidesMenus.tsx). */
  copyText?: () => Promise<string>;
  /** The document as Markdown (Word): headings, lists, tables, bold and links. */
  copyMarkdown?: () => Promise<string>;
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
    /** Puts text on the clipboard and says Copied on the bar. */
    copy: (text: string) => void;
    /** Says on the bar that the document has no text, the clipboard left as it was. */
    noText: () => void;
    /** Given only for a local file of an allowed type. */
    openInApp?: () => void;
    /** Given only for a local file: the file manager cannot show one on an SSH host. */
    reveal?: () => void;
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
  const share: MenuItemRow[] = [];
  if (doc) {
    // A scanned PDF or a Word file of pictures has no text: the clipboard keeps
    // what it held rather than being emptied under a Copied.
    const copyFrom = (make: () => Promise<string>) => () =>
      void make().then((text) => (text ? run.copy(text) : run.noText()), () => undefined);
    if (doc.copyText) {
      share.push({ id: "copy-text", icon: <CopyIcon size={13} />, label: "Copy text", onSelect: copyFrom(doc.copyText) });
    }
    if (doc.copyMarkdown) {
      share.push({ id: "copy-markdown", icon: <MarkdownIcon />, label: "Copy as Markdown", onSelect: copyFrom(doc.copyMarkdown) });
    }
  }
  share.push({ id: "copy-path", icon: <LinkIcon />, label: "Copy path", onSelect: run.copyPath });
  if (run.openInApp) share.push(openInAppRow(run.openInApp));
  if (run.reveal) share.push({ id: "reveal", icon: <FolderIcon />, label: revealLabel(input.platform), onSelect: run.reveal });
  // A deck with no text keeps the clipboard as it was, as a PDF does.
  const slides = input.slides ? slidesMenuRows(input.slides, (text) => (text ? run.copy(text) : run.noText())) : null;
  if (slides) {
    share.unshift(...slides.share);
  }
  const tools: MenuItemRow[] = [
    { id: "find", icon: <SearchIcon />, label: "Find", chord: input.findChord, onSelect: run.find },
  ];
  return {
    zoom,
    view,
    extra: slides ? { title: "Present", rows: slides.present } : undefined,
    share,
    tools,
  };
}

/** The Markdown mark: an M and a down arrow in a box. */
function MarkdownIcon() {
  return (
    <Glyph>
      <rect x="1" y="3.2" width="12" height="7.6" rx="1.2" />
      <path d="M3.4 8.6 V5.4 L5 7.2 L6.6 5.4 V8.6" />
      <path d="M9.8 5.4 V8.4 M8.5 7.2 L9.8 8.5 L11.1 7.2" />
    </Glyph>
  );
}
