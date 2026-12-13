// Every browser tab's state for the tabs and memory view: whether it sleeps,
// when it was last on screen, how much memory its page uses, and the title
// and URL to show while it has no page. BrowserPane reports here; the toolbar
// chip, the tabs popover and the agent bridge (previewRpc.ts) read and wake.

import { useSyncExternalStore } from "react";
import { AGENT_HIBERNATION_PRESETS } from "@shared/agent-hibernation";
import { presenceState } from "../agent-presence/store";
import { AUTO_SLEEP_AFTER_MS, sleepBlocker, tabsToAutoSleep, type SleepBlocker, type SleepCandidate } from "./sleepPolicy";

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
  edited: boolean;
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
    edited: false,
    memoryBytes: null,
  });
  ensureTimer();
  emit();
  readMemorySoon();
}

export function forgetBrowserTab(id: string): void {
  wakeUrls.delete(id);
  wakingTabs.delete(id);
  if (records.delete(id)) emit();
  if (!records.size && timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function noteTabPage(id: string, page: { title?: string; url?: string }): void {
  // A page that just loaded has a process to measure; the chip should not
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
  // Switching tabs is a natural moment to check, besides the minute timer.
  if (current.visible !== visible) runAutoSleep();
}

export function setTabRecording(id: string, recording: boolean): void {
  if (records.get(id)?.recording !== recording) patch(id, { recording, lastSeenAt: Date.now() });
}

// These listeners live with the webview, including the time spent taking
// its last picture. A late edit or playback start must cancel that removal.
export function watchTabActivity(id: string, page: HTMLElement): void {
  let players = 0;
  const active = (change: { playing?: boolean; edited?: boolean }) => {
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
  // Only a new document clears the edit flag. A site may change its URL
  // or handle a submit without saving the draft.
  const reset = () => {
    players = 0;
    if (page.isConnected) patch(id, { playing: false, edited: false });
  };
  page.addEventListener("did-navigate", reset);
  page.addEventListener("render-process-gone", reset);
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
    playing: record.playing,
    edited: record.edited,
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
}

export function takeWakeUrl(id: string): string | null {
  const url = wakeUrls.get(id) ?? null;
  wakeUrls.delete(id);
  return url;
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

let timer: ReturnType<typeof setInterval> | null = null;
function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => runAutoSleep(), 60_000);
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

// One reading at a time, shared by every chip and popover that asks.
let polling = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let fastPolls = 0;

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
  }, fastPolls > 0 ? 3_000 : 15_000);
}

/** Keeps memory readings coming while the caller is mounted; `fast` while a view lists them. */
export function watchTabMemory(fast: boolean): () => void {
  polling += 1;
  if (fast) fastPolls += 1;
  if (fast || polling === 1) void readMemory();
  schedulePoll();
  return () => {
    polling -= 1;
    if (fast) fastPolls -= 1;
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
