// Samples the CPU of the browser tabs on screen and tells the window once
// when one is heavy to draw while Codara draws without the graphics card
// (shared/browser-cpu-hint.ts decides). One timer for every tab, running only
// while a tab is on screen and the line could still show; nothing is run in
// the page.

import { app, webContents, type WebContents } from "electron";

import {
  CPU_HINT_SAMPLE_MS,
  cpuHintPossible,
  shouldShowCpuHint,
  withCpuSample,
  type CpuHintGate,
} from "../../shared/browser-cpu-hint";
import { gpuDrawingCurrentStatus } from "../gpu-drawing";
import type { IpcHandle } from "../ipc";
import { logMain } from "../file-log";
import { getPreferenceCached, setPreference } from "../preferences-store";
import { previewTabGuests } from "./preview-cdp";

export const CPU_HINT_SHOW_CHANNEL = "cpuDrawingHint:show";

// Tabs on screen, each with its readings since it came on screen.
const onScreen = new Map<string, number[]>();
let owner: WebContents | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let shownThisRun = false;

function gate(): CpuHintGate {
  return {
    status: gpuDrawingCurrentStatus(),
    preference: getPreferenceCached("waylandHardwareAcceleration") === true,
    dismissed: getPreferenceCached("browserCpuHintDismissed") === true,
    shownThisRun,
  };
}

function stop(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

function sample(): void {
  const current = gate();
  if (!cpuHintPossible(current) || !owner || owner.isDestroyed() || onScreen.size === 0) {
    stop();
    return;
  }
  const percentByPid = new Map(app.getAppMetrics().map((metric) => [metric.pid, metric.cpu.percentCPUUsage]));
  const guests = new Map(previewTabGuests());
  for (const [tabId, samples] of onScreen) {
    const guest = webContents.fromId(guests.get(tabId) ?? -1);
    const percent = guest && !guest.isDestroyed() ? percentByPid.get(guest.getOSProcessId()) : undefined;
    const next = percent === undefined ? [] : withCpuSample(samples, percent);
    onScreen.set(tabId, next);
    if (!shouldShowCpuHint(current, next)) continue;
    shownThisRun = true;
    stop();
    logMain("gpu", `browser tab heavy to draw on the CPU (${next.map((p) => Math.round(p)).join("%, ")}%): showing the hint`);
    owner.send(CPU_HINT_SHOW_CHANNEL, { tabId });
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
  owner = sender;
  if (!onScreen.has(tabId)) onScreen.set(tabId, []);
  timer ??= setInterval(sample, CPU_HINT_SAMPLE_MS);
}

export function registerCpuDrawingHintIpc(handle: IpcHandle): void {
  handle("cpuDrawingHint:watch", async (event, tabId: unknown, shown: unknown): Promise<void> => {
    if (typeof tabId !== "string" || !tabId) return;
    watch(event.sender, tabId, shown === true);
  });
  handle("cpuDrawingHint:dismiss", async (): Promise<void> => {
    onScreen.clear();
    stop();
    await setPreference("browserCpuHintDismissed", true);
  });
}
