import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { isFreshPartition } from "@shared/browser-partition";
import type { BrowserZoomScope } from "@shared/browser-zoom";
import { isShown } from "../find/find-router";
import { registerZoomTarget } from "../zoom/zoom-router";
import { stepZoom, zoomPercent, type ZoomAction } from "../zoom/zoom-math";
import { createPageZoomPeers, type PageZoomPeer } from "./page-zoom-peers";
import {
  createSiteZoomStore,
  MAX_PAGE_ZOOM as MAX,
  MIN_PAGE_ZOOM as MIN,
  resetLevel,
  siteLevel,
  type SiteZoomStore,
} from "./site-zoom";

// A browser tab's own zoom, as in a browser: Ctrl+wheel and pinch in the page,
// Ctrl+= / Ctrl+- / Ctrl+0 with focus anywhere in the tab (the page, the
// address bar, the toolbar), and the steps and level it hands up to the bar's
// zoom chip and View menu. By default the level belongs to the tab and stays across its navigations;
// a browser tab saves it with its record, so it comes back after a restart.
// With the browser's zoom set to the whole site, the level belongs to the
// page's site instead: kept per site (session and host, Chromium's own key),
// read again on each navigation and whenever the tab is shown. A reset goes
// to the default level.
//
// Chromium keeps one zoom per site (all file:// pages count as one) for every
// tab in a session, and Electron sets every guest to the window's zoom when
// that changes. So the tab applies its level, on top of the window's zoom,
// again after each navigation and window zoom, and whenever it is shown or
// the pointer or focus comes into it: of two tabs on one site at different
// levels, the one in use is right. Two such tabs on screen at once (docked
// side by side) can only show one zoom, so whenever one applies its level
// (a zoom, a navigation, the pointer coming in) the other takes that level
// too and their chips agree. Loaded on its own (BrowserPane and HtmlPreview
// import it lazily), like the find bar.

const onScreen = createPageZoomPeers();

const SITE_ZOOM_KEY = "codara.browserSiteZoom";
let siteLevels: SiteZoomStore | null = null;

function siteZoomStore(): SiteZoomStore {
  if (siteLevels) return siteLevels;
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // No storage: the levels last for this run.
  }
  const store = createSiteZoomStore({
    storage,
    key: SITE_ZOOM_KEY,
    persist: (site) => !isFreshPartition(site.slice(0, site.indexOf(" "))),
  });
  window.addEventListener("storage", (event) => {
    if (event.key === SITE_ZOOM_KEY) store.reload();
  });
  siteLevels = store;
  return store;
}

/**
 * Chromium's zoom key for a page: its session, and its host (or its scheme
 * when it has none, as file: pages).
 */
function siteOf(webview: Electron.WebviewTag | null): string | null {
  try {
    const url = new URL(webview?.getURL() ?? "");
    return `${webview?.getAttribute("partition") ?? ""} ${url.hostname || url.protocol}`;
  } catch {
    return null;
  }
}

export default function BrowserPageZoom({
  rootRef,
  webviewRef,
  ready,
  shown = true,
  initialZoom = 1,
  onZoomChange,
  onLevel,
  levelBeforeReady = false,
  defaultZoom = 1,
  scope = "tab",
}: {
  rootRef: RefObject<HTMLElement>;
  webviewRef: RefObject<Electron.WebviewTag | null>;
  ready: boolean;
  /** The tab is on screen. */
  shown?: boolean;
  /** The level the tab was left at (a restart), applied once the page is ready. */
  initialZoom?: number;
  /** Every change of the level, to save it with the tab. */
  onZoomChange?: (zoom: number) => void;
  /**
   * The level and its steps, for the bar that shows them (the browser
   * pane's, an HTML file tab's); null while no page is ready.
   */
  onLevel: (zoom: { level: number; apply: (action: ZoomAction) => void } | null) => void;
  /**
   * Hands the level up before the page is ready and after it crashed too:
   * the browser pane's chip shows the tab's level all along, and a reset
   * there resets the saved level for the next load.
   */
  levelBeforeReady?: boolean;
  /** The level a reset goes to, and a site with no level of its own shows. */
  defaultZoom?: number;
  /** Whether the level belongs to the tab or to the page's site. */
  scope?: BrowserZoomScope;
}) {
  const [zoom, setZoom] = useState(() => Math.min(MAX, Math.max(MIN, initialZoom)));
  const latest = useRef({ zoom, ready, shown });
  const self = useRef<PageZoomPeer | null>(null);
  latest.current = { zoom, ready, shown };
  const settings = useRef({ defaultZoom, scope });
  settings.current = { defaultZoom, scope };
  // A step taken on the whole site before the page is ready, kept for the
  // site the page then loads (null for a reset): undefined while none.
  const pendingSite = useRef<number | null | undefined>(undefined);

  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;
  const reported = useRef(zoom);
  useEffect(() => {
    if (Math.abs(reported.current - zoom) < 1e-4) return;
    reported.current = zoom;
    onZoomChangeRef.current?.(zoom);
  }, [zoom]);

  const visible = useCallback(
    () => latest.current.ready && latest.current.shown && isShown(rootRef.current),
    [rootRef],
  );

  const applyToPage = useCallback(() => {
    const webview = webviewRef.current;
    // A hidden tab (a background browser tab, an editor tab not in front)
    // would take its site's zoom from the tab on screen.
    if (!webview || !visible()) return;
    const site = siteOf(webview);
    if (settings.current.scope !== "site") pendingSite.current = undefined;
    if (settings.current.scope === "site" && site) {
      if (pendingSite.current !== undefined) siteZoomStore().set(site, pendingSite.current);
      pendingSite.current = undefined;
      const level = siteLevel(siteZoomStore().get(site), settings.current.defaultZoom);
      if (Math.abs(level - latest.current.zoom) > 1e-4) {
        latest.current.zoom = level;
        setZoom(level);
      }
    }
    try {
      // Only a change is written: the observers fire often (every resize),
      // and a write the page does not need still reaches the guest.
      const factor = window.spark.view.getZoomFactor() * latest.current.zoom;
      if (Math.abs(webview.getZoomFactor() - factor) > 1e-4) webview.setZoomFactor(factor);
    } catch {
      // The guest is between loads; the next navigation applies it.
      return;
    }
    onScreen.share(self.current, site, latest.current.zoom);
  }, [webviewRef, visible]);

  useEffect(() => {
    applyToPage();
  }, [ready, shown, zoom, scope, defaultZoom, applyToPage]);

  useEffect(() => {
    const entry: PageZoomPeer = {
      site: () => (visible() ? siteOf(webviewRef.current) : null),
      // Taken at once, not at the next render: two panes shown together with
      // stale levels would otherwise keep handing each other the old one.
      adopt: (level) => {
        latest.current.zoom = level;
        setZoom(level);
      },
    };
    self.current = entry;
    const remove = onScreen.add(entry);
    return () => {
      remove();
      self.current = null;
    };
  }, [webviewRef, visible]);

  useEffect(() => {
    const webview = webviewRef.current;
    const root = rootRef.current;
    if (!webview || !root || !ready) return;
    // The window's zoom changes its CSS size, so a resize covers it; a pane
    // that comes back on screen (an editor tab brought to front) grows from
    // nothing, which the observer sees.
    // did-navigate is the first point the new site's zoom can be set: before
    // the commit, a write lands on the old site's entry.
    webview.addEventListener("did-navigate", applyToPage);
    window.addEventListener("resize", applyToPage);
    const observer = new ResizeObserver(applyToPage);
    observer.observe(root);
    // An editor tab or a docked pane is hidden with visibility, which keeps
    // its size, and marked aria-hidden: watch that to reapply when shown.
    const surface = root.parentElement?.closest("[aria-hidden]");
    const watcher = new MutationObserver(applyToPage);
    if (surface)
      watcher.observe(surface, {
        attributes: true,
        attributeFilter: ["aria-hidden", "style"],
      });
    root.addEventListener("pointerenter", applyToPage);
    root.addEventListener("focusin", applyToPage);
    return () => {
      webview.removeEventListener("did-navigate", applyToPage);
      window.removeEventListener("resize", applyToPage);
      observer.disconnect();
      watcher.disconnect();
      root.removeEventListener("pointerenter", applyToPage);
      root.removeEventListener("focusin", applyToPage);
    };
  }, [webviewRef, rootRef, ready, applyToPage]);

  const act = useCallback(
    (action: ZoomAction) => {
      const current = latest.current.zoom;
      const reset = action === "reset";
      const next = typeof action === "number" ? action : reset ? resetLevel(settings.current.defaultZoom) : stepZoom(current, action === "in" ? 1 : -1, MIN, MAX);
      latest.current.zoom = next;
      setZoom(next);
      // Before the page is ready its address is the last one or a blank page,
      // not the site the step is meant for: the step waits for that site.
      const onSite = settings.current.scope === "site";
      const own = onSite && latest.current.ready ? siteOf(webviewRef.current) : null;
      if (own) siteZoomStore().set(own, reset ? null : next);
      pendingSite.current = onSite && !latest.current.ready ? (reset ? null : next) : undefined;
      onScreen.share(self.current, visible() ? siteOf(webviewRef.current) : null, next);
    },
    [visible, webviewRef],
  );

  useEffect(
    () =>
      registerZoomTarget({
        root: () => rootRef.current,
        eligible: () => latest.current.ready && isShown(rootRef.current),
        zoom: act,
      }),
    [rootRef, act],
  );

  useEffect(
    () =>
      window.spark.view.onGuestWheelZoom((webContentsId, direction) => {
        let own: number | null = null;
        try {
          own = webviewRef.current?.getWebContentsId() ?? null;
        } catch {
          // Not attached yet: not this tab's page.
        }
        if (own === webContentsId) act(direction);
      }),
    [webviewRef, act],
  );

  const onLevelRef = useRef(onLevel);
  onLevelRef.current = onLevel;
  useEffect(() => {
    onLevelRef.current(ready || levelBeforeReady ? { level: zoom, apply: act } : null);
  }, [ready, levelBeforeReady, zoom, act]);
  useEffect(() => () => onLevelRef.current(null), []);

  // Screen readers hear the level when it changes.
  return (
    <span className="spark-sr-only" aria-live="polite">
      {Math.abs(zoom - 1) < 1e-3 ? "Page zoom 100%" : `Page zoom ${zoomPercent(zoom)}`}
    </span>
  );
}
