// window.spark.gpuDrawing: the renderer side of src/main/gpu-drawing.ts. The
// switch is an ordinary preference (waylandHardwareAcceleration) written
// through window.spark.preferences; this area reads what this run does about
// it and acknowledges the one-time notice. The browser pane's line about a
// busy page is src/main/browser/cpu-drawing-hint.ts; closing it is the
// browserCpuHintDismissed preference.

import { ipcRenderer } from "electron";

import type { GpuDrawingStatus } from "@shared/gpu-drawing";
import { subscribe } from "../subscribe";

export const gpuDrawingApi = {
  /** null before main decided (never, once a window exists). */
  status: (): Promise<GpuDrawingStatus | null> => ipcRenderer.invoke("gpuDrawing:status"),
  /** The notice after Codara turned the switch off was shown; it is not shown again. */
  noticeShown: (): Promise<void> => ipcRenderer.invoke("gpuDrawing:noticeShown"),
  /** A browser tab came on screen or left it: main samples its page only while it is on. */
  watchTab: (tabId: string, shown: boolean): Promise<void> => ipcRenderer.invoke("cpuHint:watch", tabId, shown),
  /** Main found a tab on screen busy while Codara draws without the graphics card. */
  onTabHint: subscribe<{ tabId: string }>("cpuHint:show"),
};
