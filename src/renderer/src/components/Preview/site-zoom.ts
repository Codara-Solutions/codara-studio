// Which level a browser tab shows, under the browser's zoom settings, and
// the levels kept per site when a zoom belongs to the whole site. Pure (the
// storage is handed in), so scripts/test-browser-default-zoom.cjs runs it.

import type { PreviewTabView } from "../../tabs/types";

/** The levels a browser tab's page can show (BrowserPageZoom steps within them). */
export const MIN_PAGE_ZOOM = 0.25;
export const MAX_PAGE_ZOOM = 5;
/** Sites kept; the one set longest ago goes first. */
export const SITE_ZOOM_LIMIT = 200;
/** A site key longer than this is not a session and a host: not kept. */
const MAX_SITE_KEY = 300;

export function usablePageZoom(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_PAGE_ZOOM && value <= MAX_PAGE_ZOOM;
}

/** The level a browser tab opens at: the one it was left at, else the default. */
export function openingLevel(saved: number | undefined, defaultLevel: number): number {
  return usablePageZoom(saved) ? saved : defaultLevel;
}

/** A reset goes back to the default level, as Ctrl+0 does in a browser. */
export function resetLevel(defaultLevel: number): number {
  return defaultLevel;
}

/** With the zoom per site, the level a page shows: its site's, or the default for a site with none. */
export function siteLevel(saved: number | undefined, defaultLevel: number): number {
  return saved ?? defaultLevel;
}

/**
 * A browser tab's saved view after a change. 100% is kept too: a tab keeps
 * its level when the default level (Settings, Browser) changes, and only a
 * tab with none saved opens at the default.
 */
export function mergePreviewView(saved: PreviewTabView | undefined, change: PreviewTabView): PreviewTabView | undefined {
  const merged: PreviewTabView = { ...saved, ...change };
  const next: PreviewTabView = {
    ...(merged.zoom !== undefined ? { zoom: merged.zoom } : {}),
    ...(merged.responsive ? { responsive: true } : {}),
  };
  return Object.keys(next).length ? next : undefined;
}

/**
 * Settings, Browser, Default zoom's description. It names the Reset zoom
 * keys only while they are bound: Keyboard shortcuts can change or clear them.
 */
export function defaultZoomDesc(resetKeys: string): string {
  const reset = resetKeys ? `A reset (${resetKeys}, or a click on the zoom level)` : "A reset (a click on the zoom level)";
  return `The level a new browser tab opens at. ${reset} goes back to it. Open tabs keep their level.`;
}

export interface SiteZoomStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface SiteZoomStore {
  get: (site: string) => number | undefined;
  /** Keeps `level` for the site; null forgets it, so the site opens at the default. */
  set: (site: string, level: number | null) => void;
  /** Reads the saved levels again (another window wrote them). */
  reload: () => void;
}

/**
 * The levels kept per site: only the site key (session and host, as
 * Chromium keys its zoom) and the level, at most `limit` of them. A site the
 * `persist` test refuses (a logged-out tab's in-memory session, gone after a
 * restart) is kept for this run only.
 */
export function createSiteZoomStore(options: {
  storage: SiteZoomStorage | null;
  key: string;
  limit?: number;
  persist?: (site: string) => boolean;
}): SiteZoomStore {
  const limit = options.limit ?? SITE_ZOOM_LIMIT;
  const persist = options.persist ?? (() => true);
  // Oldest first, so the first entries are the ones to drop.
  let saved = new Map<string, number>();
  const session = new Map<string, number>();

  const load = () => {
    const next = new Map<string, number>();
    try {
      const raw: unknown = JSON.parse(options.storage?.getItem(options.key) ?? "[]");
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [site, level] = entry as [unknown, unknown];
          if (typeof site !== "string" || !site || site.length > MAX_SITE_KEY || !usablePageZoom(level)) continue;
          next.delete(site);
          next.set(site, level);
        }
      }
    } catch {
      // A broken record keeps no levels.
    }
    while (next.size > limit) next.delete(next.keys().next().value as string);
    saved = next;
  };

  const write = () => {
    try {
      options.storage?.setItem(options.key, JSON.stringify([...saved]));
    } catch {
      // Storage full or gone: the levels stay for this run.
    }
  };

  load();
  return {
    get: (site) => session.get(site) ?? saved.get(site),
    set(site, level) {
      if (!site || site.length > MAX_SITE_KEY) return;
      const usable = level !== null && usablePageZoom(level);
      if (!persist(site)) {
        if (usable) session.set(site, level);
        else session.delete(site);
        return;
      }
      // Another window may have written since this one read.
      load();
      saved.delete(site);
      if (usable) saved.set(site, level);
      while (saved.size > limit) saved.delete(saved.keys().next().value as string);
      write();
    },
    reload: load,
  };
}
