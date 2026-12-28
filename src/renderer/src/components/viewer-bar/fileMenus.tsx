import { MARKDOWN_STYLES, READER_BACKGROUNDS, type MarkdownStyle, type ReaderBackground } from "@shared/types";
import { DevToolsIcon, ExternalLinkIcon, ReloadIcon } from "../icons";
import { DevicesIcon } from "../Preview/capture/icons";
import { CopyIcon, ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { zoomPercent } from "../zoom/zoom-math";
import { ctrl, type Chord } from "../../shortcuts/chord";
import { FolderIcon, GoToLineIcon, LinkIcon, OutlineIcon, RichTextIcon, SearchIcon, ShareIcon, WrapIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menus of the file tabs that carry the new bar so far: Markdown,
// HTML files, and code and text. A row appears when its action works in the
// mode on screen, and keys are shown only where they work. The code editor
// (a code file, or Markdown and HTML in Edit) has its text size, full screen
// on F11 and Go to line on Ctrl G; these keys are the editor's own, so they
// act only while it has focus. A Markdown preview adds its Outline, and any
// Markdown tab Copy as rich text. An HTML preview adds Phone, tablet and
// desktop, the browser pane's sizes view on the file.

export type FileMenuKind = "markdown" | "html" | "code" | "notebook";

/** The editor's keys for full screen and Go to line (its keymap in EditorPane). */
const EDITOR_FULLSCREEN_CHORD: Chord = { ctrl: false, meta: false, alt: false, shift: false, key: "F11" };
const GO_TO_LINE_CHORD: Chord = ctrl("g");

export interface FileMenuInput {
  kind: FileMenuKind;
  /** The rendered preview is on screen (Markdown and HTML in Preview). */
  preview: boolean;
  /**
   * The zoom of what is on screen, once it has handed it up: the preview's,
   * or the code editor's text size.
   */
  zoom: ViewerZoomHandle | null;
  /** Full screen: null where it is not offered. */
  fullscreen: boolean | null;
  /** Word wrap and its bound keys: null where there is no code editor on screen. */
  wrap: { on: boolean; chord?: Chord } | null;
  /** The Markdown preview's outline beside the text: null where it is not offered. */
  outline?: boolean | null;
  /** A JSON file laid out to read: null where it is not offered. */
  formatted?: boolean | null;
  readingStyle?: { value: MarkdownStyle; set: (style: MarkdownStyle) => void };
  background?: BackgroundChoice;
  /** An HTML preview at phone, tablet and desktop widths (the browser's sizes view): null where it is not offered. */
  responsive?: boolean | null;
  /** Find's bound keys; none when the user unbound them. */
  findChord?: Chord;
  /** Share as link is set up and the file may be shared. */
  canShare: boolean;
  /** The file's text is loaded. */
  canCopySource: boolean;
  /** The file lives on an SSH host, which a browser tab and the file manager cannot reach. */
  remote?: boolean;
  /** An HTML page's own tools, once its page is ready. */
  reload?: () => void;
  devTools?: () => void;
  platform: string;
  run: {
    toggleFullscreen: () => void;
    toggleWrap: () => void;
    toggleOutline: () => void;
    toggleFormatted?: () => void;
    toggleResponsive: () => void;
    share: () => void;
    copySource: () => void;
    copyRichText: () => void;
    copyPath: () => void;
    /** Given only for a local file of an allowed type, never for HTML. */
    openInApp?: () => void;
    reveal: () => void;
    openInBrowser: () => void;
    find: () => void;
    goToLine: () => void;
  };
}

/** The file manager's name on this platform, as the file tree says it. */
export function revealLabel(platform: string): string {
  if (platform.startsWith("Mac")) return "Reveal in Finder";
  if (platform.startsWith("Win")) return "Reveal in File Explorer";
  return "Reveal in File Manager";
}

/**
 * Open in default app, between Copy path and the reveal row on every type
 * that has it. The tab passes `open` only for a local file whose type is on
 * the allow list (@shared/open-in-app); main checks the file again.
 */
export function openInAppRow(open: () => void): MenuItemRow {
  return {
    id: "open-in-app",
    icon: <ExternalLinkIcon size={13} />,
    label: "Open in default app",
    title: "Opens the file in the app your system uses for its type",
    onSelect: open,
  };
}

/**
 * Whether a file tab draws its bar. Markdown and code need their text, but an
 * HTML page loads in its own webview even when the editor cannot read the file
 * (over the text limit, unreadable, not UTF-8), and the bar is then the only
 * place its zoom, Reload and Developer tools live.
 */
export function fileBarShown(kind: FileMenuKind, docStatus: string, preview: boolean): boolean {
  return docStatus === "ready" || (kind === "html" && preview);
}

export interface BackgroundChoice {
  value: ReaderBackground;
  set: (background: ReaderBackground) => void;
}

export function backgroundRow(choice: BackgroundChoice): MenuItemRow {
  const labels = { theme: "Theme", paper: "Paper", charcoal: "Charcoal" };
  return {
    id: "background",
    icon: (
      <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden>
        <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.2" fill="none" />
        <path d="M7 1.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" />
      </svg>
    ),
    label: "Background",
    value: labels[choice.value],
    title: "Change the reading background",
    options: READER_BACKGROUNDS.map(id => ({
      id, label: labels[id], selected: id === choice.value, onSelect: () => choice.set(id),
    })),
  };
}

export function fileViewMenu(input: FileMenuInput): ViewMenuSpec {
  const { kind, run } = input;
  const editor = input.wrap !== null;
  const view: MenuItemRow[] = [];
  if (input.wrap) {
    view.push({
      id: "wrap",
      icon: <WrapIcon />,
      label: "Word wrap",
      chord: input.wrap.chord,
      checked: input.wrap.on,
      onSelect: run.toggleWrap,
    });
  }
  if (input.formatted != null && run.toggleFormatted) {
    view.push({ id: "formatted", icon: <OutlineIcon />, label: "Formatted", title: "Lay the JSON out to read. The file stays as it is", checked: input.formatted, onSelect: run.toggleFormatted });
  }
  const reading = input.readingStyle;
  if (kind === "markdown" && input.preview && reading) {
    const labels = { handbook: "Handbook", reader: "Reader", technical: "Technical" };
    view.push({
      id: "reading-style",
      icon: <RichTextIcon />,
      label: "Reading style",
      value: labels[reading.value],
      title: "Use this style for all Markdown previews",
      options: MARKDOWN_STYLES.map(id => ({
        id, label: labels[id], selected: id === reading.value, onSelect: () => reading.set(id),
      })),
    });
  }
  if ((kind === "markdown" || kind === "notebook") && input.preview && input.background) {
    view.push(backgroundRow(input.background));
  }
  if (kind === "markdown" && input.preview && input.outline != null) {
    view.push({ id: "outline", icon: <OutlineIcon />, label: "Outline", checked: input.outline, onSelect: run.toggleOutline });
  }
  if (kind === "html" && input.preview && input.responsive != null) {
    view.push({
      id: "responsive",
      icon: <DevicesIcon size={13} />,
      label: "Phone, tablet and desktop",
      checked: input.responsive,
      onSelect: run.toggleResponsive,
    });
  }
  if (input.fullscreen !== null) {
    // In the editor, Escape stays the editor's (Vim, find, completion), so
    // F11 enters and leaves; a preview leaves on Escape.
    view.push({
      id: "fullscreen",
      icon: input.fullscreen ? <ExitFullScreenIcon size={13} /> : <FullScreenIcon size={13} />,
      label: input.fullscreen ? "Leave full screen" : "Full screen",
      chord: editor ? EDITOR_FULLSCREEN_CHORD : input.fullscreen ? ESCAPE : undefined,
      onSelect: run.toggleFullscreen,
    });
  }

  const share: MenuItemRow[] = [];
  if (kind !== "code" && input.canShare) {
    share.push({ id: "share", icon: <ShareIcon />, label: "Share as link", onSelect: run.share });
  }
  if (input.canCopySource) {
    share.push({ id: "copy-source", icon: <CopyIcon size={13} />, label: "Copy source", onSelect: run.copySource });
  }
  if (kind === "markdown" && input.canCopySource) {
    // The rendered document for mail and documents, plain text beside it.
    share.push({ id: "copy-rich", icon: <RichTextIcon />, label: "Copy as rich text", onSelect: run.copyRichText });
  }
  share.push({ id: "copy-path", icon: <LinkIcon />, label: "Copy path", onSelect: run.copyPath });
  if (kind === "html" && !input.remote) {
    share.push({ id: "open-browser", icon: <ExternalLinkIcon size={13} />, label: "Open in browser", onSelect: run.openInBrowser });
  }
  // An HTML file opens in a browser, which runs its scripts: never offered there.
  if (kind !== "html" && !input.remote && run.openInApp) share.push(openInAppRow(run.openInApp));
  // The file manager cannot show a file on an SSH host.
  if (!input.remote) share.push({ id: "reveal", icon: <FolderIcon />, label: revealLabel(input.platform), onSelect: run.reveal });

  // A remote page has no preview to search: it shows a notice, not the page.
  const tools: MenuItemRow[] =
    kind === "html" && input.preview && input.remote
      ? []
      : [{ id: "find", icon: <SearchIcon />, label: "Find", chord: input.findChord, onSelect: run.find }];
  if (editor) {
    tools.push({ id: "goto-line", icon: <GoToLineIcon />, label: "Go to line", chord: GO_TO_LINE_CHORD, onSelect: run.goToLine });
  }
  if (kind === "html" && input.preview && input.reload) {
    tools.push({ id: "reload", icon: <ReloadIcon size={13} />, label: "Reload", onSelect: input.reload });
  }
  if (kind === "html" && input.preview && input.devTools) {
    tools.push({ id: "devtools", icon: <DevToolsIcon size={13} />, label: "Developer tools", onSelect: input.devTools });
  }

  const zoom = input.preview || editor ? input.zoom : null;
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
