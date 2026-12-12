// Samples the CPU of the browser tabs on screen and tells the window once
// when one stays busy while Codara draws without the graphics card
// (shared/browser-cpu-hint.ts decides). One timer for every tab, running only
// while a tab is on screen in a window that is shown and the line could still
// show (closing the line sets browserCpuHintDismissed, which the next reading
// sees); nothing is run in the page. A hidden or minimized window pauses the
// timer until it is shown again; a reload of the window forgets its tabs,
// since the new page reports the ones it shows.

import { availableParallelism } from "node:os";

import { app, BrowserWindow, webContents, type WebContents } from "electron";

import {
  CPU_HINT_SAMPLE_MS,
  cpuHintPossible,
  oneCorePercent,
  shouldShowCpuHint,
  withCpuSample,
  type CpuHintGate,
} from "../../shared/browser-cpu-hint";
import { gpuDrawingCurrentStatus } from "../gpu-drawing";
import type { IpcHandle } from "../ipc";
import { logMain } from "../file-log";
import { getPreferenceCached } from "../preferences-store";
import { previewTabGuests } from "./preview-cdp";

// Tabs on screen, each with its readings since it came on screen.
const onScreen = new Map<string, number[]>();
let owner: WebContents | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let shownThisRun = false;
// What this run does about the graphics card cannot change while the line can
// still show, so it is read from disk once main decided, not on every reading.
let status: CpuHintGate["status"] = null;

function gate(): CpuHintGate {
  status ??= gpuDrawingCurrentStatus();
  return {
    status,
    preference: getPreferenceCached("waylandHardwareAcceleration") === true,
    dismissed: getPreferenceCached("browserCpuHintDismissed") === true,
    shownThisRun,
  };
}

function stop(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** The window is hidden to the tray or minimized: nothing of it is on screen. */
function ownerHidden(): boolean {
  const win = owner && !owner.isDestroyed() ? BrowserWindow.fromWebContents(owner) : null;
  return !win || win.isDestroyed() || !win.isVisible() || win.isMinimized();
}

function start(): void {
  if (onScreen.size === 0 || ownerHidden() || !cpuHintPossible(gate())) return;
  timer ??= setInterval(sample, CPU_HINT_SAMPLE_MS);
}

/** The window's page is gone or replaced: its tabs report again from the new page. */
function forgetTabs(): void {
  onScreen.clear();
  stop();
}

/** Once per window: pause while it is hidden, forget its tabs when its page goes. */
function follow(sender: WebContents): void {
  owner = sender;
  const win = BrowserWindow.fromWebContents(sender);
  if (win) {
    // Reset the readings: a page hidden for a while starts its ten seconds again.
    const resume = () => {
      if (sender !== owner) return;
      for (const tabId of onScreen.keys()) onScreen.set(tabId, []);
      start();
    };
    const pause = () => {
      if (sender === owner) stop();
    };
    win.on("show", resume);
    win.on("restore", resume);
    win.on("hide", pause);
    win.on("minimize", pause);
  }
  sender.on("did-start-navigation", (details) => {
    if (sender === owner && details.isMainFrame && !details.isSameDocument) forgetTabs();
  });
  sender.on("render-process-gone", () => {
    if (sender === owner) forgetTabs();
  });
  sender.once("destroyed", () => {
    if (sender !== owner) return;
    forgetTabs();
    owner = null;
  });
}

const followed = new WeakSet<WebContents>();

function sample(): void {
  const current = gate();
  if (!cpuHintPossible(current) || !owner || owner.isDestroyed() || onScreen.size === 0 || ownerHidden()) {
    stop();
    return;
  }
  const cores = availableParallelism();
  const percentByPid = new Map(
    app.getAppMetrics().map((metric) => [metric.pid, oneCorePercent(metric.cpu.percentCPUUsage, cores)]),
  );
  const guests = new Map(previewTabGuests());
  for (const [tabId, samples] of onScreen) {
    const guest = webContents.fromId(guests.get(tabId) ?? -1);
    const percent = guest && !guest.isDestroyed() ? percentByPid.get(guest.getOSProcessId()) : undefined;
    const next = percent === undefined ? [] : withCpuSample(samples, percent);
    onScreen.set(tabId, next);
    if (!shouldShowCpuHint(current, next)) continue;
    shownThisRun = true;
    stop();
    logMain("gpu", `browser tab busy while drawing on the CPU (${next.map((p) => Math.round(p)).join("%, ")}%): showing the hint`);
    owner.send("cpuHint:show", { tabId });
    return;
  }
}

function watch(sender: WebContents, tabId: string, shown: boolean): void {
  if (!shown) {
    onScreen.delete(tabId);
    if (onScreen.size === 0) stop();
    return;
  }
  if (!cpuHintPossible(gate())) return;
  // Tabs of another window are not this one's: start over with the new one.
  if (owner && owner !== sender) forgetTabs();
  if (!followed.has(sender)) {
    followed.add(sender);
    follow(sender);
  }
  owner = sender;
  if (!onScreen.has(tabId)) onScreen.set(tabId, []);
  start();
}

export function registerCpuDrawingHintIpc(handle: IpcHandle): void {
  handle("cpuHint:watch", async (event, tabId: unknown, shown: unknown): Promise<void> => {
    if (typeof tabId !== "string" || !tabId) return;
    watch(event.sender, tabId, shown === true);
  });
}
