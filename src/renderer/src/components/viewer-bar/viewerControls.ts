import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import type { ZoomAction } from "../zoom/zoom-math";
import type { CsvViewHandle } from "./dataMenus";
import type { DocumentViewHandle } from "./documentMenus";
import type { SlidesViewHandle } from "./slidesMenus";

// What a viewer inside a file tab hands up to the tab's bar: its zoom, the
// tools only it can run (an HTML page's reload and developer tools) and a CSV
// table's view settings. The tab owns one store; the viewer writes into it and
// only the bar reads it, so a zoom step re-renders the bar and not the whole
// editor pane.

/** A fit the zoom list offers above its levels. */
export interface ZoomFit {
  id: "width" | "page";
  label: string;
  on: boolean;
  run: () => void;
}

export interface ViewerZoomHandle {
  /** 1 is the file's own size: a page's paper size, an image's pixels, text as set in Studio. */
  level: number;
  fits?: ZoomFit[];
  /** The levels the list offers, where the viewer has only a few (a CSV table's text sizes). */
  levels?: number[];
  apply: (action: ZoomAction) => void;
  /** Gives the viewer focus back, so the zoom keys reach it after a click on the bar. */
  focus: () => void;
  /** The level a reset goes to, where it is a fixed level (a browser tab's default). */
  resetTo?: number;
}

/** A paged document's place: the page (or slide) at the top of the pane. */
export interface ViewerPagerHandle {
  unit: "page" | "slide";
  /** 1-based. */
  current: number;
  count: number;
  /** Scrolls to that page's top. */
  go: (page: number) => void;
  /** Gives the document focus back after the pager took it. */
  focus: () => void;
}

export interface ViewerControls {
  zoom?: ViewerZoomHandle;
  /** The code editor's text size, while the editor is on screen. */
  editorZoom?: ViewerZoomHandle;
  pager?: ViewerPagerHandle;
  /** The type's own editing controls on the bar (EditTools.tsx). */
  control?: ReactNode;
  /** What the file holds, at the bar's left: a table's size and the sum of its selection. */
  facts?: ReactNode;
  reload?: () => void;
  devTools?: () => void;
  csv?: CsvViewHandle;
  slides?: SlidesViewHandle;
  /** A PDF's, Word document's or deck's own rows: Whole page (Whole slide in a deck). */
  document?: DocumentViewHandle;
}

export interface ViewerControlsStore {
  get: () => ViewerControls;
  set: (patch: Partial<ViewerControls>) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createViewerControlsStore(): ViewerControlsStore {
  let state: ViewerControls = {};
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (patch) => {
      const next = { ...state, ...patch };
      if ((Object.keys(next) as Array<keyof ViewerControls>).every((key) => next[key] === state[key])) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const ViewerControlsContext = createContext<ViewerControlsStore | null>(null);

const EMPTY: ViewerControls = {};
const noSubscribe = () => () => undefined;

export function useViewerControls(store: ViewerControlsStore | null): ViewerControls {
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.get ?? (() => EMPTY));
}

/** Puts one control on the tab's bar while this viewer is mounted. */
export function usePublishViewerControl<K extends keyof ViewerControls>(key: K, value: ViewerControls[K]): void {
  const store = useContext(ViewerControlsContext);
  useEffect(() => {
    store?.set({ [key]: value } as Partial<ViewerControls>);
  }, [store, key, value]);
  useEffect(() => () => store?.set({ [key]: undefined } as Partial<ViewerControls>), [store, key]);
}
