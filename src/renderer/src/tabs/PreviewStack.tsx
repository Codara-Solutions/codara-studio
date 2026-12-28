import React, { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import BrowserPane, {
  type BrowserPaneHandle,
} from "../components/Preview/BrowserPane";
import {
  registerPreviewTab,
  setActivePreviewTab,
  unregisterPreviewTab,
  updatePreviewTabUrl,
} from "../components/Preview/registry";
import { setBrowserFullScreen, useAnyBrowserFullScreen } from "../components/Preview/fullScreen";
import { usablePageZoom } from "../components/Preview/site-zoom";
import type { PreviewTab, PreviewTabView, Tab, TabId } from "./types";
import type { DockRef } from "./dock";
import {
  DOCK_CONTENT_Z,
  getDockVersion,
  peekDockPlacementSnapshot,
  registerDockElement,
  subscribeDockChanges,
} from "./dockGeometry";

// PreviewStack hosts preview tabs. Each <BrowserPane> wraps an Electron
// <webview>, which is a full Chromium renderer process (~40-80MB resident
// each).
//
// Lifetime policy: every open preview tab stays mounted for as long as it
// exists — same pattern terminals use. Switching away just toggles CSS
// visibility; coming back later restores the page exactly where the user
// left it (scroll position, form state, websockets, dev-server HMR
// connections all survive). The webview's renderer process is only torn
// down when the tab itself is closed.
//
// Earlier versions unmounted previews 30s after switching away to reclaim
// renderer memory, but the resulting "page reloaded itself while I was in
// another tab" experience broke the user's trust in the preview surface.
// Memory cost (~40-80MB per open preview) is bounded by tab count and is
// acceptable on modern machines for the persistence guarantee.
//
// To free memory anyway, a tab can sleep (components/Preview/tabs-memory/):
// BrowserPane removes its webview but stays mounted, keeping the title, URL,
// history and a picture, and loads the page again when the tab is shown. The user
// decides, or auto-sleep does after 30 minutes unseen; never while a tab is
// in use (sleepPolicy.ts).
//
// Full screen lifts one tab's wrapper over the window with CSS
// (.bp-fullscreen) rather than moving it, for the same reason docking never
// moves the webview: re-parenting it reloads the page.

interface Props {
  workspaceId: string | null;
  workspaceActive: boolean;
  tabs: Tab[];
  activeId: TabId | null;
  // Previews docked into a terminal tab's split grid are positioned by that
  // grid instead of filling the workbench — see dockGeometry.ts. The webview
  // element itself never moves in the DOM, which is the whole point:
  // re-parenting one reloads its guest.
  dockIndex: ReadonlyMap<TabId, DockRef>;
  onUrlChange: (id: TabId, url: string) => void;
  onViewChange: (id: TabId, view: PreviewTabView) => void;
}

// The saved record is user-editable localStorage: only a zoom the pane can
// show and a literal true are taken.
function savedView(view: PreviewTabView | undefined): PreviewTabView {
  const zoom = view?.zoom;
  return {
    zoom: usablePageZoom(zoom) ? zoom : undefined,
    responsive: view?.responsive === true,
  };
}

// React.memo: the useTabs API object is memoized, so PreviewStack only
// re-renders when the tab list / active id / callback genuinely change.
function PreviewStack({ tabs, activeId, dockIndex, onUrlChange, onViewChange, workspaceId, workspaceActive }: Props) {
  // One subscription for the whole stack (hooks can't be called per-tab inside
  // the map below). Only flips when a docked cell's shown-state changes —
  // never on a rect write, which goes straight to the element's style.
  useSyncExternalStore(subscribeDockChanges, getDockVersion, getDockVersion);
  const fullScreen = useAnyBrowserFullScreen();
  // Memoize the filtered list so it keeps a stable identity when an
  // unrelated tab kind mutates.
  const previews = useMemo(
    () => tabs.filter((t): t is PreviewTab => t.kind === "preview"),
    [tabs],
  );

  // Stable per-tab url callbacks.
  const urlChangeRef = useRef(onUrlChange);
  useEffect(() => {
    urlChangeRef.current = onUrlChange;
  }, [onUrlChange]);

  const callbacks = useRef(new Map<TabId, (url: string) => void>());
  const getUrlCallback = (id: TabId) => {
    let cb = callbacks.current.get(id);
    if (!cb) {
      cb = (url: string) => urlChangeRef.current(id, url);
      callbacks.current.set(id, cb);
    }
    return cb;
  };

  const viewChangeRef = useRef(onViewChange);
  viewChangeRef.current = onViewChange;
  const viewCallbacks = useRef(new Map<TabId, (view: PreviewTabView) => void>());
  const getViewCallback = (id: TabId) => {
    let cb = viewCallbacks.current.get(id);
    if (!cb) {
      cb = (view: PreviewTabView) => viewChangeRef.current(id, view);
      viewCallbacks.current.set(id, cb);
    }
    return cb;
  };

  // Stable per-tab callback refs: an inline arrow would re-register (and so
  // re-apply geometry) on every render.
  const dockRefs = useRef(new Map<TabId, (el: HTMLDivElement | null) => void>());
  const getDockRef = (id: TabId) => {
    let ref = dockRefs.current.get(id);
    if (!ref) {
      ref = (el: HTMLDivElement | null) => registerDockElement(id, el);
      dockRefs.current.set(id, ref);
    }
    return ref;
  };

  const handles = useRef(new Map<TabId, BrowserPaneHandle | null>());
  // Track the most recent URL fed into the registry so the per-tab url
  // callback below only re-syncs on actual change.
  const lastRegisteredUrl = useRef(new Map<TabId, string>());
  const setHandle = (
    id: TabId,
    h: BrowserPaneHandle | null,
    url: string,
    runId: string | null,
    partition: string | null,
  ) => {
    // React replaces imperative handles during navigation. Keep control
    // ownership until the replacement arrives; closed tabs are removed below.
    if (h) {
      handles.current.set(id, h);
      registerPreviewTab({ id, handle: h, url, runId, workspaceId, partition });
      lastRegisteredUrl.current.set(id, url);
    }
  };
  useEffect(() => () => {
    for (const id of handles.current.keys()) unregisterPreviewTab(id);
  }, []);

  const handleRefs = useRef(new Map<TabId, (handle: BrowserPaneHandle | null) => void>());
  const getHandleRef = (tab: PreviewTab) => {
    let callback = handleRefs.current.get(tab.id);
    if (!callback) {
      callback = (handle) => setHandle(tab.id, handle, tab.url, tab.runId ?? null, tab.partition ?? null);
      handleRefs.current.set(tab.id, callback);
    }
    return callback;
  };

  // GC for tabs that have been closed entirely (no longer in the previews
  // list). Drop callbacks and handles so a future tab id reuse can't pick
  // up stale state.
  useEffect(() => {
    const live = new Set(previews.map((t) => t.id));
    for (const id of handleRefs.current.keys()) {
      if (!live.has(id)) handleRefs.current.delete(id);
    }
    for (const id of callbacks.current.keys()) {
      if (!live.has(id)) callbacks.current.delete(id);
    }
    for (const id of viewCallbacks.current.keys()) {
      if (!live.has(id)) viewCallbacks.current.delete(id);
    }
    for (const id of handles.current.keys()) {
      if (!live.has(id)) {
        handles.current.delete(id);
        unregisterPreviewTab(id);
        lastRegisteredUrl.current.delete(id);
      }
    }
  }, [previews]);

  // Only the visible workspace supplies the default scope. Selecting chat
  // preserves the last-viewed browser marker for references such as "this tab".
  useEffect(() => {
    if (workspaceActive) setActivePreviewTab(activeId ?? null, workspaceId);
  }, [activeId, workspaceId, workspaceActive]);

  // Keep the registry's per-tab URL in sync with the live tab list (covers
  // address-bar navigations the parent didn't drive).
  useEffect(() => {
    for (const t of previews) {
      const prev = lastRegisteredUrl.current.get(t.id);
      if (prev !== t.url) {
        updatePreviewTabUrl(t.id, t.url, t.runId ?? null);
        lastRegisteredUrl.current.set(t.id, t.url);
      }
    }
  }, [previews]);

  // Full screen ends when its tab stops being the one on screen: another tab
  // was picked, its dock cell was hidden, or its workspace was left.
  const fullScreenTab = previews.find((t) => t.id === fullScreen.tabId) ?? null;
  const fullScreenShown = fullScreenTab
    ? workspaceActive && (dockIndex.has(fullScreenTab.id) ? (peekDockPlacementSnapshot(fullScreenTab.id)?.shown ?? false) : fullScreenTab.id === activeId)
    : true;
  useEffect(() => {
    if (fullScreenTab && !fullScreenShown) setBrowserFullScreen(fullScreenTab.id, "off");
  }, [fullScreenShown, fullScreenTab]);

  if (previews.length === 0) return null;
  return (
    // pointer-events:none on the outer so this stack's empty space doesn't
    // absorb clicks meant for whichever stack is paint-order below it. The
    // active inner wrapper re-enables pointer-events:auto.
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      {previews.map((t) => {
        const docked = dockIndex.has(t.id);
        // A docked preview shows whenever its host terminal tab is on screen —
        // it is no longer the active tab itself.
        const visible = !workspaceActive ? false : docked
          ? (peekDockPlacementSnapshot(t.id)?.shown ?? false)
          : t.id === activeId;
        const full = fullScreen.tabId === t.id && visible;
        const view = savedView(t.view);
        return (
          <div
            key={t.id}
            ref={getDockRef(t.id)}
            className={full ? "bp-fullscreen" : undefined}
            // Marks the element the grid positions, so the docked frame is
            // addressable without reaching through to the <webview> (which
            // sits below the address bar and is a smaller box).
            data-dock-content-id={docked ? t.id : undefined}
            // Lets the jump palette focus this tab's page.
            data-tab-content={t.id}
            aria-hidden={!visible}
            style={
              docked
                ? {
                    position: "absolute",
                    // Placeholder box only: the registry overwrites the frame
                    // imperatively as soon as the host publishes its layout.
                    inset: 0,
                    zIndex: DOCK_CONTENT_Z,
                    visibility: "hidden",
                    pointerEvents: "none",
                    overflow: "hidden",
                    // Top corners belong to the DockedPaneChrome band above.
                    borderRadius: "0 0 var(--terminal-pane-radius) var(--terminal-pane-radius)",
                  }
                : {
                    position: "absolute",
                    inset: 0,
                    zIndex: visible ? 2 : 1,
                    visibility: visible ? "visible" : "hidden",
                    pointerEvents: visible ? "auto" : "none",
                  }
            }
          >
            <BrowserPane
              ref={getHandleRef(t)}
              tabId={t.id}
              url={t.url}
              partition={t.partition}
              visible={visible}
              workspaceId={workspaceId}
              onUrlChange={getUrlCallback(t.id)}
              savedZoom={view.zoom}
              savedResponsive={view.responsive}
              onViewChange={getViewCallback(t.id)}
              onReady={(webContentsId) =>
                window.spark.previewBridge.announce?.({ tabId: t.id, webContentsId })
              }
            />
          </div>
        );
      })}
    </div>
  );
}

export default React.memo(PreviewStack);
