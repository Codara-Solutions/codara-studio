// The browser's zoom settings (Settings, Browser): the level a new browser
// tab opens at, which a reset goes back to, and whether a zoom belongs to the
// tab or to the page's whole site. Shared so main normalizes what the
// renderer offers.

export const BROWSER_DEFAULT_ZOOMS = [0.9, 1, 1.1, 1.25] as const;

export type BrowserDefaultZoom = (typeof BROWSER_DEFAULT_ZOOMS)[number];

/** "tab": the level stays with the tab across its pages. "site": with the page's site, for every tab. */
export type BrowserZoomScope = "tab" | "site";

export const BROWSER_ZOOM_SCOPES: readonly BrowserZoomScope[] = ["tab", "site"];

export function normalizeBrowserDefaultZoom(value: unknown): BrowserDefaultZoom {
  return BROWSER_DEFAULT_ZOOMS.find((level) => typeof value === "number" && Math.abs(level - value) < 1e-6) ?? 1;
}

export function normalizeBrowserZoomScope(value: unknown): BrowserZoomScope {
  return value === "site" ? "site" : "tab";
}
