import { DevToolsIcon, ExternalLinkIcon, ReloadIcon } from "../icons";
import { DevicesIcon } from "../Preview/capture/icons";
import { SCHEME_CHOICES, type SchemeChoice } from "../Preview/capture/responsiveScheme";
import { CopyIcon, ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { zoomPercent } from "../zoom/zoom-math";
import type { Chord } from "../../shortcuts/chord";
import { SearchIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import type { ViewerZoomHandle } from "./viewerControls";

// The browser pane's View menu: what its More menu held, its page zoom (on
// the keys and a chip before), Find (Ctrl F before), Reload without cache
// (Shift-click on Reload before) and full screen (a bar button before). Only
// what the pane could already do; keys show where they are bound today.

export interface BrowserMenuInput {
  /** The tab has an address. Most rows need a page. */
  hasPage: boolean;
  /** The id agents pass as tabId, or null outside a registered tab. */
  tabId: string | null;
  /** The page's zoom, once its page is ready. */
  zoom: ViewerZoomHandle | null;
  responsive: boolean;
  /** The light or dark switch of the sizes view, offered while that view is on. */
  scheme: SchemeChoice;
  fullScreen: boolean;
  /** The bound keys, as the shortcuts table holds them; none when unbound. */
  fullScreenChord?: Chord;
  devToolsChord?: Chord;
  findChord?: Chord;
  run: {
    toggleResponsive: () => void;
    chooseScheme: (scheme: SchemeChoice) => void;
    toggleFullScreen: () => void;
    copyTabId: (detail: "id" | "full") => void;
    openExternal: () => void;
    find: () => void;
    hardReload: () => void;
    devTools: () => void;
  };
}

export function browserViewMenu(input: BrowserMenuInput): ViewMenuSpec {
  const { run, hasPage } = input;
  const noPage = !hasPage;

  const view: MenuItemRow[] = [
    {
      id: "responsive",
      icon: <DevicesIcon size={13} />,
      label: "Phone, tablet and desktop",
      checked: input.responsive,
      disabled: noPage,
      onSelect: run.toggleResponsive,
    },
  ];
  if (input.responsive && hasPage) {
    const current = SCHEME_CHOICES.find((choice) => choice.id === input.scheme) ?? SCHEME_CHOICES[0];
    view.push({
      id: "scheme",
      icon: <SchemeIcon />,
      label: "Color scheme",
      value: current.label,
      options: SCHEME_CHOICES.map((choice) => ({
        id: choice.id,
        label: choice.label,
        selected: choice.id === input.scheme,
        onSelect: () => run.chooseScheme(choice.id),
      })),
    });
  }
  view.push({
    id: "fullscreen",
    icon: input.fullScreen ? <ExitFullScreenIcon size={13} /> : <FullScreenIcon size={13} />,
    label: input.fullScreen ? "Leave full screen" : "Full screen",
    chord: input.fullScreen ? ESCAPE : input.fullScreenChord,
    onSelect: run.toggleFullScreen,
  });

  const share: MenuItemRow[] = [];
  if (input.tabId) {
    share.push(
      {
        id: "copy-tab-id",
        icon: <CopyIcon size={13} />,
        label: "Copy tab id for an agent",
        title: `Copies ${input.tabId}, which agents pass as tabId`,
        onSelect: () => run.copyTabId("id"),
      },
      {
        id: "copy-tab-reference",
        icon: <CopyIcon size={13} />,
        label: "Copy id, URL and session",
        onSelect: () => run.copyTabId("full"),
      },
    );
  }
  share.push({
    id: "open-external",
    icon: <ExternalLinkIcon size={13} />,
    label: "Open in system browser",
    disabled: noPage,
    onSelect: run.openExternal,
  });

  const tools: MenuItemRow[] = [
    { id: "find", icon: <SearchIcon />, label: "Find", chord: input.findChord, disabled: noPage, onSelect: run.find },
    {
      id: "hard-reload",
      icon: <ReloadIcon size={13} />,
      label: "Reload without cache",
      disabled: noPage,
      onSelect: run.hardReload,
    },
    {
      id: "devtools",
      icon: <DevToolsIcon size={13} />,
      label: "Developer tools",
      chord: input.devToolsChord,
      disabled: noPage,
      onSelect: run.devTools,
    },
  ];

  const zoom = input.zoom;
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

// The sun of the agent sleep controls, on the 14px grid.
function SchemeIcon() {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      aria-hidden
    >
      <circle cx="7" cy="7" r="2.4" />
      <path d="M7 1.4 V2.6 M7 11.4 V12.6 M1.4 7 H2.6 M11.4 7 H12.6 M3 3 L3.8 3.8 M10.2 10.2 L11 11 M11 3 L10.2 3.8 M3.8 10.2 L3 11" />
    </svg>
  );
}
