// Every browser tab's state for the tabs and memory view: whether it sleeps,
// when it was last on screen, how much memory its page uses, and the title
// and URL to show while it has no page. BrowserPane reports here; the tabs
// view and the agent bridge (previewRpc.ts) read and wake.

import { useSyncExternalStore } from "react";
import { AGENT_HIBERNATION_PRESETS } from "@shared/agent-hibernation";
import { presenceState, subscribePresence } from "../agent-presence/store";
import { holdPreviewCapturePaint } from "../capturePaint";
import { hasPageDialog, subscribePageDialogs } from "../pageDialogs";
import { AUTO_SLEEP_AFTER_MS, mayThrottle, nextCheckAt, sleepBlocker, tabsToAutoSleep, type SleepBlocker, type SleepCandidate } from "./sleepPolicy";

export interface BrowserTabRecord {
  id: string;
  workspaceId: string | null;
  title: string;
  url: string;
  visible: boolean;
  lastSeenAt: number;
  asleep: boolean;
  asleepAt: number | null;
  /** The page's last picture, shown while it sleeps. */
  snapshot: string | null;
  isolated: boolean;
  recording: boolean;
  playing: boolean;
  /** Sound with no media element behind it, such as Web Audio. */
  audible: boolean;
  edited: boolean;
  downloading: boolean;
  devTools: boolean;
  /** Main holds its back and forward history while it has no page. */
  history: boolean;
  /** The page process's memory at the last reading; null asleep or unread. */
  memoryBytes: number | null;
}

const records = new Map<string, BrowserTabRecord>();
const listeners = new Set<() => void>();
let version = 0;
let list: BrowserTabRecord[] = [];
let appMemoryBytes: number | null = null;
let workspaceNames = new Map<string, string>();

const AUTO_SLEEP_KEY = "codara.browser.autoSleep";
let autoSleepMinutes = readAutoSleep();

function readAutoSleep(): number {
  try {
    const stored = window.localStorage.getItem(AUTO_SLEEP_KEY);
    if (stored === "off") return 0;
    const preset = AGENT_HIBERNATION_PRESETS.find(({ value }) => String(value) === stored);
    if (preset) return preset.value;
  } catch {
    /* no local storage */
  }
  // The old switch stored "on" for the default half hour.
  return AUTO_SLEEP_AFTER_MS / 60_000;
}

function emit(): void {
  version += 1;
  list = [...records.values()];
  for (const listener of listeners) listener();
  settle();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function patch(id: string, change: Partial<BrowserTabRecord>): void {
  const current = records.get(id);
  if (!current) return;
  let changed = false;
  for (const key of Object.keys(change) as Array<keyof BrowserTabRecord>) {
    if (current[key] !== change[key]) changed = true;
  }
  if (!changed) return;
  records.set(id, { ...current, ...change });
  emit();
}

export function noteBrowserTab(id: string, input: { workspaceId: string | null; url: string; isolated: boolean }): void {
  const current = records.get(id);
  if (current) {
    patch(id, { workspaceId: input.workspaceId, isolated: input.isolated, url: current.url || input.url });
    return;
  }
  records.set(id, {
    id,
    workspaceId: input.workspaceId,
    title: "",
    url: input.url,
    visible: false,
    lastSeenAt: Date.now(),
    asleep: false,
    asleepAt: null,
    snapshot: null,
    isolated: input.isolated,
    recording: false,
    playing: false,
    audible: false,
    edited: false,
    downloading: false,
    devTools: false,
    history: false,
    memoryBytes: null,
  });
  watchers.set(id, subscribePresence(id, settle));
  if (records.size === 1) stopDialogs = subscribePageDialogs(settle);
  emit();
  readMemorySoon();
}

export function forgetBrowserTab(id: string): void {
  wakeUrls.delete(id);
  wakingTabs.delete(id);
  // React's development remount forgets a tab whose page stays in place.
  if (!pages.get(id)?.isConnected) pages.delete(id);
  throttled.delete(id);
  watchers.get(id)?.();
  watchers.delete(id);
  const record = records.get(id);
  if (!record) return;
  if (record.history) void window.spark?.previewBridge?.parkTab?.({ tabId: id, webContentsId: null })?.catch?.(() => {});
  records.delete(id);
  if (!records.size) stopDialogs();
  emit();
}

export function noteTabPage(id: string, page: { title?: string; url?: string }): void {
  // A page that just loaded has a process to measure; the view should not
  // wait for the next poll to count it.
  if (records.get(id)?.memoryBytes === null) readMemorySoon();
  const change: Partial<BrowserTabRecord> = {};
  if (page.title !== undefined) change.title = page.title;
  if (page.url) change.url = page.url;
  patch(id, change);
}

export function noteTabVisible(id: string, visible: boolean): void {
  const current = records.get(id);
  if (!current) return;
  // The idle interval starts when the tab leaves the screen.
  if (current.visible !== visible || visible) patch(id, { visible, lastSeenAt: Date.now() });
  // Switching tabs is a natural moment to check, besides the timer.
  if (current.visible !== visible) runAutoSleep();
}

export function setTabRecording(id: string, recording: boolean): void {
  if (records.get(id)?.recording !== recording) patch(id, { recording, lastSeenAt: Date.now() });
}

// These listeners live with the webview, including the time spent taking
// its last picture. A late edit or playback start must cancel that removal.
export function watchTabActivity(id: string, page: HTMLElement): void {
  let players = 0;
  pages.set(id, page);
  throttled.delete(id);
  const active = (change: Partial<BrowserTabRecord>) => {
    if (page.isConnected) patch(id, { ...change, asleep: false, asleepAt: null, lastSeenAt: Date.now() });
  };
  page.addEventListener("media-started-playing", () => {
    if (++players === 1) active({ playing: true });
  });
  page.addEventListener("media-paused", () => {
    if (players > 0 && --players === 0) active({ playing: false });
  });
  page.addEventListener("ipc-message", (event) => {
    if ("channel" in event && event.channel === "spark:page-edited") active({ edited: true });
  });
  page.addEventListener("devtools-opened", () => active({ devTools: true }));
  page.addEventListener("devtools-closed", () => active({ devTools: false }));
  // Main can only set a page that is attached.
  page.addEventListener("dom-ready", () => {
    throttled.delete(id);
    settle();
  });
  // Only a new document clears the edit flag. A site may change its URL
  // or handle a submit without saving the draft.
  const reset = () => {
    players = 0;
    if (page.isConnected) patch(id, { playing: false, audible: false, edited: false });
  };
  page.addEventListener("did-navigate", reset);
  page.addEventListener("render-process-gone", reset);
}

/** What only main sees a page do: sound without a media element, downloads. */
export function noteGuestUse(webContentsId: unknown, use: Record<string, unknown>): void {
  for (const [id, page] of pages) {
    if (guestId(page) !== webContentsId || records.get(id)?.asleep) continue;
    patch(id, {
      ...(typeof use.audible === "boolean" ? { audible: use.audible } : {}),
      ...(typeof use.downloads === "number" ? { downloading: use.downloads > 0 } : {}),
      lastSeenAt: Date.now(),
    });
  }
}

export function setTabMemory(id: string, memoryBytes: number | null): void {
  patch(id, { memoryBytes });
}

function candidate(record: BrowserTabRecord): SleepCandidate {
  const presence = presenceState(record.id);
  return {
    id: record.id,
    asleep: record.asleep,
    visible: record.visible,
    lastSeenAt: record.lastSeenAt,
    isolated: record.isolated,
    recording: record.recording,
    playing: record.playing || record.audible,
    edited: record.edited,
    downloading: record.downloading,
    dialog: hasPageDialog(record.id),
    devTools: record.devTools,
    agentActiveAt: presence.activeAt || null,
  };
}

/** Why the tab cannot sleep right now, or null. */
export function tabSleepBlocker(id: string): SleepBlocker | null {
  const record = records.get(id);
  return record ? sleepBlocker(candidate(record), Date.now()) : null;
}

/** Puts a tab to sleep; refused while it is in use. */
export function sleepTab(id: string): boolean {
  const record = records.get(id);
  if (!record || record.asleep || sleepBlocker(candidate(record), Date.now())) return false;
  wakingTabs.delete(id);
  patch(id, { asleep: true, asleepAt: Date.now(), memoryBytes: null });
  return true;
}

// The URL an agent navigates a sleeping tab to, so it wakes there instead of
// loading its old page first.
const wakeUrls = new Map<string, string>();
// Woken tabs whose page has not reached dom-ready yet, whoever woke them (the
// user's click, the tab coming on screen, an agent), with when they woke: an
// agent's call waits, but not on a page that never got there.
const wakingTabs = new Map<string, number>();
const WAKE_SETTLE_MS = 15_000;

export function wakeTab(id: string, url?: string): void {
  const record = records.get(id);
  if (!record?.asleep) return;
  if (url) wakeUrls.set(id, url);
  wakingTabs.set(id, Date.now());
  patch(id, { asleep: false, asleepAt: null, lastSeenAt: Date.now() });
  readMemorySoon();
}

export function isTabWaking(id: string): boolean {
  const since = wakingTabs.get(id);
  if (since === undefined) return false;
  if (Date.now() - since < WAKE_SETTLE_MS) return true;
  wakingTabs.delete(id);
  return false;
}

/** The tab's page reached dom-ready. */
export function noteTabReady(id: string): void {
  wakingTabs.delete(id);
  patch(id, { snapshot: null });
}

export function takeWakeUrl(id: string): string | null {
  const url = wakeUrls.get(id) ?? null;
  wakeUrls.delete(id);
  return url;
}

export function setTabHistory(id: string, history: boolean): void {
  patch(id, { history });
}

/** Whether the tab's next page can take its history back, asked once per wake. */
export function takeTabHistory(id: string): boolean {
  const history = records.get(id)?.history ?? false;
  patch(id, { history: false });
  return history;
}

export function setTabSnapshot(id: string, snapshot: string | null): void {
  patch(id, { snapshot });
}

export function isTabAsleep(id: string): boolean {
  return records.get(id)?.asleep ?? false;
}

/** Sleeps every awake tab outside the workspace on screen that may sleep. */
export function sleepTabsOutside(workspaceId: string | null): number {
  let count = 0;
  for (const record of [...records.values()]) {
    if (record.workspaceId !== workspaceId && sleepTab(record.id)) count += 1;
  }
  return count;
}

export function setAutoSleepMinutes(minutes: number): void {
  if (!AGENT_HIBERNATION_PRESETS.some(({ value }) => value === minutes)) return;
  autoSleepMinutes = minutes;
  try {
    window.localStorage.setItem(AUTO_SLEEP_KEY, minutes ? String(minutes) : "off");
  } catch {
    /* the choice holds for this session only */
  }
  emit();
  if (minutes) runAutoSleep();
}

export function runAutoSleep(now = Date.now()): string[] {
  const due = tabsToAutoSleep([...records.values()].map(candidate), now, {
    enabled: autoSleepMinutes > 0,
    afterMs: autoSleepMinutes * 60_000,
  });
  for (const id of due) sleepTab(id);
  return due;
}

const pages = new Map<string, HTMLElement>();
const watchers = new Map<string, () => void>();
let stopDialogs = () => {};
// What each tab's page was last told; a page starts unthrottled.
const throttled = new Map<string, boolean>();
let timer: ReturnType<typeof setTimeout> | null = null;

function guestId(page: HTMLElement | undefined): number | null {
  try {
    const id = (page as { getWebContentsId?: () => number } | undefined)?.getWebContentsId?.();
    return typeof id === "number" ? id : null;
  } catch {
    return null; // not attached yet
  }
}

// Runs on every change of a tab and sets one timer for the next moment that
// has no event of its own, so nothing ticks while the tabs are left alone.
function settle(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const now = Date.now();
  let next = Infinity;
  for (const record of records.values()) {
    const tab = candidate(record);
    if (!tab.asleep) throttle(record.id, mayThrottle(tab, now));
    next = Math.min(next, nextCheckAt(tab, now, autoSleepMinutes * 60_000) ?? Infinity);
  }
  if (next === Infinity) return;
  timer = setTimeout(() => {
    timer = null;
    runAutoSleep();
    settle();
  }, Math.max(1_000, next - now));
}

function throttle(id: string, on: boolean): void {
  if ((throttled.get(id) ?? false) === on) return;
  const webContentsId = guestId(pages.get(id));
  if (webContentsId === null) return;
  throttled.set(id, on);
  void (async () => {
    await window.spark?.previewBridge?.throttleTab?.({ webContentsId, on });
    // Chromium slows a page as it goes out of sight, not one that already
    // is: a hidden page is laid out once more, unseen, and hidden again.
    const page = pages.get(id);
    if (!on || !page || records.get(id)?.visible || !throttled.get(id)) return;
    const { release } = holdPreviewCapturePaint(page);
    setTimeout(release, 100);
  })().catch(() => {});
}

export function setBrowserWorkspaceNames(names: ReadonlyArray<readonly [string, string]>): void {
  const next = new Map(names);
  if (next.size === workspaceNames.size && [...next].every(([id, name]) => workspaceNames.get(id) === name)) return;
  workspaceNames = next;
  emit();
}

export function browserWorkspaceName(id: string | null): string {
  return (id && workspaceNames.get(id)) || "Other workspace";
}

export function appMemory(): number | null {
  return appMemoryBytes;
}

// One reading at a time, however many views are open.
let polling = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;

// Whole megabytes: the readings move by a few kilobytes every time, and only
// a change the user can see is worth re-rendering every pane for.
function toMegabytes(bytes: number | null | undefined): number | null {
  return typeof bytes === "number" ? Math.round(bytes / 1_048_576) * 1_048_576 : null;
}

async function readMemory(): Promise<void> {
  const read = window.spark?.previewBridge?.tabMemory;
  if (!read) return;
  try {
    const reading = await read();
    const appBytes = toMegabytes(reading.appBytes);
    let changed = appMemoryBytes !== appBytes;
    appMemoryBytes = appBytes;
    for (const record of records.values()) {
      const bytes = record.asleep ? null : toMegabytes(reading.tabs[record.id]);
      if (record.memoryBytes !== bytes) {
        records.set(record.id, { ...record, memoryBytes: bytes });
        changed = true;
      }
    }
    if (changed) emit();
  } catch {
    /* the readout stays at its last value */
  }
}

let soonTimer: ReturnType<typeof setTimeout> | null = null;
function readMemorySoon(): void {
  if (soonTimer || polling === 0) return;
  soonTimer = setTimeout(() => {
    soonTimer = null;
    void readMemory();
  }, 1_000);
}

function schedulePoll(): void {
  if (pollTimer || polling === 0) return;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    await readMemory();
    schedulePoll();
  }, 3_000);
}

/** Keeps memory readings coming while a view lists them; nothing reads them otherwise. */
export function watchTabMemory(): () => void {
  polling += 1;
  void readMemory();
  schedulePoll();
  return () => {
    polling -= 1;
    if (polling === 0 && pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };
}

const getVersion = () => version;

export function useBrowserTabs(): BrowserTabRecord[] {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return list;
}

export function useBrowserTab(id: string | undefined): BrowserTabRecord | null {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return id ? records.get(id) ?? null : null;
}

export function useAutoSleepMinutes(): number {
  return useSyncExternalStore(subscribe, () => autoSleepMinutes);
}
