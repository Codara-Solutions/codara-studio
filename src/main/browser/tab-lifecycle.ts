// What the pane needs from main to rest a hidden browser tab: whether
// Chromium may slow its page, and its history while the tab sleeps.
//
// History: a sleeping tab has no guest, so its entries (which carry the
// scroll position and the form text Chromium saves with them) wait here by
// tab id. The new guest must get them before its first load: Electron refuses
// to restore into a guest that has loaded a page. So the pane gives the new
// webview a placeholder address (shared/browser-tabs.ts), which is taken out
// as the webview attaches, and the history is restored in its place.

import { app, type NavigationEntry, type WebContents } from "electron";

import { parseHistorySrc } from "../../shared/browser-tabs";
import { onTrustedPreviewGuestAttached } from "../main-window-trust";
import { requestPreviewOp } from "../preview-bridge";

interface TabHistory {
  entries: NavigationEntry[];
  index: number;
}

const PARKED_LIMIT = 100;
const parked = new Map<string, TabHistory>();
const restoring = new WeakMap<WebContents, TabHistory>();
let nextGuest: TabHistory | null = null;

/** Keep a tab's history while it has no page. False when there is none to keep. */
export function parkTabHistory(tabId: string, guest: WebContents): boolean {
  const entries = guest.navigationHistory.getAllEntries();
  const index = guest.navigationHistory.getActiveIndex();
  if (!entries[index]) return false;
  parked.delete(tabId);
  parked.set(tabId, { entries, index });
  while (parked.size > PARKED_LIMIT) parked.delete(parked.keys().next().value as string);
  return true;
}

export function dropTabHistory(tabId: string): void {
  parked.delete(tabId);
}

/** The history to open a woken tab with: `url` is a new page an agent wakes it for, after the page it slept on. */
function takeTabHistory(tabId: string, url: string): TabHistory | null {
  const history = parked.get(tabId);
  if (!history) return null;
  parked.delete(tabId);
  if (history.entries[history.index].url === url) return history;
  const entries = [...history.entries.slice(0, history.index + 1), { url, title: "" }];
  return { entries, index: entries.length - 1 };
}

/** From will-attach-webview: swaps a placeholder address for the tab's history, or for its plain URL. */
export function resolveHistorySrc(params: Record<string, string>): void {
  nextGuest = null;
  const wanted = parseHistorySrc(params.src);
  if (!wanted) return;
  nextGuest = takeTabHistory(wanted.tabId, wanted.url);
  params.src = nextGuest ? "" : wanted.url;
}

function reportUse(guest: WebContents, use: { audible?: boolean; downloads?: number }): void {
  if (guest.isDestroyed()) return;
  void requestPreviewOp("tab_use", { webContentsId: guest.id, ...use }).catch(() => {});
}

const watchedSessions = new WeakSet<Electron.Session>();
const downloads = new WeakMap<WebContents, number>();

function watchDownloads(session: Electron.Session): void {
  if (watchedSessions.has(session)) return;
  watchedSessions.add(session);
  session.on("will-download", (_event, item, guest) => {
    if (!guest || guest.getType() !== "webview") return;
    const count = (change: number) => {
      downloads.set(guest, (downloads.get(guest) ?? 0) + change);
      reportUse(guest, { downloads: downloads.get(guest) });
    };
    count(1);
    item.once("done", () => count(-1));
  });
}

let registered = false;

export function registerTabLifecycle(): void {
  if (registered) return;
  registered = true;
  // Electron creates the guest in the same turn as will-attach-webview, so
  // the next guest made is the one the history was taken for.
  app.on("web-contents-created", (_event, wc) => {
    if (!nextGuest || wc.getType() !== "webview") return;
    restoring.set(wc, nextGuest);
    nextGuest = null;
  });
  onTrustedPreviewGuestAttached((guest) => {
    const history = restoring.get(guest);
    if (history) {
      restoring.delete(guest);
      guest.navigationHistory.restore(history).catch(() => {});
    }
    // Web Audio plays without the media events a webview reports.
    guest.on("audio-state-changed", ({ audible }) => reportUse(guest, { audible }));
    watchDownloads(guest.session);
  });
}
