// The site icon of each browser tab. Main fetches it and hands back a small
// PNG (src/main/browser/site-icons.ts); here it is kept per tab and once per
// site, so a restored, sleeping or recent page shows its icon without a load.
// Only the site's origin and the icon are stored, on this computer, and a
// logged-out tab's icon stays with the tab.

import { useSyncExternalStore } from "react";
import { siteOf, type SiteIcon } from "@shared/browser-tabs";

const KEY = "codara.browser.siteIcons";
const SITE_LIMIT = 100;
const STORED_CHARS = 12_000;
/** How long an answer for the same addresses holds; a site that had no icon is asked again sooner. */
const FRESH_MS = 10 * 60_000;
const FRESH_NONE_MS = 60_000;
/** A page that animates its icon gets one fetch in this time. */
const PAUSE_MS = 1_000;

export interface TabIconReport {
  webContentsId: number;
  url: string;
  icons: string[];
  isolated: boolean;
}

interface TabIcon {
  site: string;
  icon: SiteIcon | null;
}

const tabs = new Map<string, TabIcon>();
const answers = new Map<string, { at: number; icon: SiteIcon | null }>();
const pending = new Map<string, { report: TabIconReport | null }>();
const listeners = new Set<() => void>();
let sites: Map<string, SiteIcon> | null = null;

function load(): Map<string, SiteIcon> {
  if (sites) return sites;
  sites = new Map();
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    for (const [site, src, tone] of (Array.isArray(stored) ? stored : []).slice(-SITE_LIMIT) as unknown[][]) {
      if (typeof site !== "string" || typeof src !== "string" || !src.startsWith("data:image/png;base64,")) continue;
      sites.set(site, { src, tone: tone === "dark" || tone === "light" ? tone : null });
    }
  } catch {
    /* start without icons */
  }
  return sites;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function keepForSite(site: string, icon: SiteIcon): void {
  const known = load();
  if (icon.src.length > STORED_CHARS || known.get(site)?.src === icon.src) return;
  known.delete(site);
  known.set(site, icon);
  while (known.size > SITE_LIMIT) known.delete(known.keys().next().value as string);
  try {
    window.localStorage.setItem(KEY, JSON.stringify([...known].map(([origin, { src, tone }]) => [origin, src, tone])));
  } catch {
    /* the icons hold for this session only */
  }
}

// A data: icon can be long; its length and ends tell it apart well enough.
const short = (url: string) => (url.length > 600 ? `${url.length}:${url.slice(0, 200)}${url.slice(-200)}` : url);

function setTab(tabId: string, next: TabIcon): void {
  const now = tabs.get(tabId);
  if (now && now.site === next.site && now.icon?.src === next.icon?.src) return;
  tabs.set(tabId, next);
  emit();
}

/** The page of a tab named its icons. The tab keeps the icon it has until the answer is in. */
export function noteTabIcons(tabId: string, report: TabIconReport): void {
  const waiting = pending.get(tabId);
  if (waiting) {
    waiting.report = report;
    return;
  }
  const site = siteOf(report.url);
  if (!site) return;
  const key = [report.isolated ? tabId : "", site, ...report.icons.map(short)].join("\n");
  const known = answers.get(key);
  if (known && Date.now() - known.at < (known.icon ? FRESH_MS : FRESH_NONE_MS)) {
    setTab(tabId, { site, icon: known.icon });
    return;
  }
  const turn: { report: TabIconReport | null } = { report: null };
  pending.set(tabId, turn);
  void window.spark.previewBridge
    .siteIcon({ webContentsId: report.webContentsId, url: report.url, icons: report.icons })
    .catch(() => null)
    .then((icon) => {
      if (pending.get(tabId) !== turn) return; // the tab closed
      answers.delete(key);
      answers.set(key, { at: Date.now(), icon });
      while (answers.size > SITE_LIMIT) answers.delete(answers.keys().next().value as string);
      if (icon && !report.isolated) keepForSite(site, icon);
      // Another page may be waiting its turn: its own answer follows.
      setTab(tabId, { site, icon });
      setTimeout(() => {
        if (pending.get(tabId) !== turn) return;
        pending.delete(tabId);
        if (turn.report) noteTabIcons(tabId, turn.report);
      }, turn.report && siteOf(turn.report.url) !== site ? 0 : PAUSE_MS);
    });
}

export function forgetTabIcon(tabId: string): void {
  pending.delete(tabId);
  tabs.delete(tabId);
}

/** With the rest of what the browser remembers. Open tabs keep the icon they show. */
export function clearSiteIcons(): void {
  load().clear();
  answers.clear();
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* nothing was stored */
  }
  emit();
}

/** The icon to show for a page; an icon of another site is never shown for it. */
export function siteIconFor(tabId: string | null, url: string, isolated: boolean): SiteIcon | null {
  const site = siteOf(url);
  if (!site) return null;
  const tab = tabId ? tabs.get(tabId) : undefined;
  if (tab?.site === site) return tab.icon;
  return isolated ? null : load().get(site) ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSiteIcon(tabId: string | null, url: string, isolated: boolean): SiteIcon | null {
  return useSyncExternalStore(subscribe, () => siteIconFor(tabId, url, isolated));
}
