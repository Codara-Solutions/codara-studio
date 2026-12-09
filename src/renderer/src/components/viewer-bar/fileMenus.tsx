import { DevToolsIcon, ExternalLinkIcon, ReloadIcon } from "../icons";
import { CopyIcon, ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { zoomPercent } from "../zoom/zoom-math";
import type { Chord } from "../../shortcuts/chord";
import { FolderIcon, LinkIcon, SearchIcon, ShareIcon, WrapIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menus of the file tabs that carry the new bar so far: Markdown,
// HTML files, and code and text. Each holds only what the tab could already
// do (the design page's EXISTS rows); a row appears when its action works in
// the mode on screen, and keys are shown only where they work today.

export type FileMenuKind = "markdown" | "html" | "code";

export interface FileMenuInput {
  kind: FileMenuKind;
  /** The rendered preview is on screen (Markdown and HTML in Preview). */
  preview: boolean;
  /** The preview's zoom, once the preview has handed it up. */
  zoom: ViewerZoomHandle | null;
  /** Full screen: null where it is not offered (the editor). */
  fullscreen: boolean | null;
  /** Word wrap and its bound keys: null where there is no editor on screen. */
  wrap: { on: boolean; chord?: Chord } | null;
  /** Find's bound keys; none when the user unbound them. */
  findChord?: Chord;
  /** Share as link is set up and the file may be shared. */
  canShare: boolean;
  /** The file's text is loaded. */
  canCopySource: boolean;
  /** The file lives on an SSH host, which a browser tab cannot load. */
  remote?: boolean;
  /** An HTML page's own tools, once its page is ready. */
  reload?: () => void;
  devTools?: () => void;
  platform: string;
  run: {
    toggleFullscreen: () => void;
    toggleWrap: () => void;
    share: () => void;
    copySource: () => void;
    copyPath: () => void;
    reveal: () => void;
    openInBrowser: () => void;
    find: () => void;
  };
}

/** The file manager's name on this platform, as the file tree says it. */
export function revealLabel(platform: string): string {
  if (platform.startsWith("Mac")) return "Reveal in Finder";
  if (platform.startsWith("Win")) return "Reveal in File Explorer";
  return "Reveal in File Manager";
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

export function fileViewMenu(input: FileMenuInput): ViewMenuSpec {
  const { kind, run } = input;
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
  if (input.fullscreen !== null) {
    view.push({
      id: "fullscreen",
      icon: input.fullscreen ? <ExitFullScreenIcon size={13} /> : <FullScreenIcon size={13} />,
      label: input.fullscreen ? "Leave full screen" : "Full screen",
      chord: input.fullscreen ? ESCAPE : undefined,
      onSelect: run.toggleFullscreen,
    });
  }

  const share: MenuItemRow[] = [];
  if (kind !== "code" && input.canShare) {
    share.push({ id: "share", icon: <ShareIcon />, label: "Share as link", onSelect: run.share });
  }
  if (kind !== "code" && input.canCopySource) {
    share.push({ id: "copy-source", icon: <CopyIcon size={13} />, label: "Copy source", onSelect: run.copySource });
  }
  share.push({ id: "copy-path", icon: <LinkIcon />, label: "Copy path", onSelect: run.copyPath });
  if (kind === "html" && !input.remote) {
    share.push({ id: "open-browser", icon: <ExternalLinkIcon size={13} />, label: "Open in browser", onSelect: run.openInBrowser });
  }
  share.push({ id: "reveal", icon: <FolderIcon />, label: revealLabel(input.platform), onSelect: run.reveal });

  const tools: MenuItemRow[] = [
    { id: "find", icon: <SearchIcon />, label: "Find", chord: input.findChord, onSelect: run.find },
  ];
  if (kind === "html" && input.preview && input.reload) {
    tools.push({ id: "reload", icon: <ReloadIcon size={13} />, label: "Reload", onSelect: input.reload });
  }
  if (kind === "html" && input.preview && input.devTools) {
    tools.push({ id: "devtools", icon: <DevToolsIcon size={13} />, label: "Developer tools", onSelect: input.devTools });
  }

  const zoom = input.preview ? input.zoom : null;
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
