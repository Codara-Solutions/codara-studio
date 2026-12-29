// The browser pane's tabs and memory view and full screen, shared by
// src/main/browser/preview-tabs.ts and window.spark.previewBridge.

export interface BrowserTabMemory {
  /** Bytes per browser tab id, for tabs whose page is running. */
  tabs: Record<string, number>;
  /** Every Codara process together. */
  appBytes: number;
}

export interface BrowserFullScreenRequest {
  tabId: string | null;
  /** "window" fills the Codara window; "display" also makes the window full screen. */
  mode: "off" | "window" | "display";
}

/** An icon that is nearly all dark or all light, which one of the themes would hide. */
export type SiteIconTone = "dark" | "light" | null;

export interface SiteIcon {
  /** A PNG data URL of at most 32 by 32 pixels, made in main. */
  src: string;
  tone: SiteIconTone;
}

/** The site an icon belongs to; null for a page that is on no site (a file, about:blank). */
export function siteOf(pageUrl: string): string | null {
  try {
    const { protocol, origin } = new URL(pageUrl);
    return protocol === "http:" || protocol === "https:" ? origin : null;
  } catch {
    return null;
  }
}

// A woken tab's webview starts at this address, which main swaps for the
// tab's saved history before anything loads (src/main/browser/tab-lifecycle.ts).
const HISTORY_SRC = "about:blank#codara-history=";

export function historySrc(tabId: string, url: string): string {
  return HISTORY_SRC + encodeURIComponent(JSON.stringify([tabId, url]));
}

export function parseHistorySrc(src: unknown): { tabId: string; url: string } | null {
  if (typeof src !== "string" || !src.startsWith(HISTORY_SRC)) return null;
  try {
    const [tabId, url] = JSON.parse(decodeURIComponent(src.slice(HISTORY_SRC.length))) as unknown[];
    return typeof tabId === "string" && typeof url === "string" ? { tabId, url } : null;
  } catch {
    return null;
  }
}
