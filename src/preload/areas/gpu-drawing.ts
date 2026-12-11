// window.spark.gpuDrawing: the renderer side of src/main/gpu-drawing.ts. The
// switch is an ordinary preference (waylandHardwareAcceleration) written
// through window.spark.preferences; this area reads what this run does about
// it and acknowledges the one-time notice. The browser pane's line about a
// heavy page is src/main/browser/cpu-drawing-hint.ts.

import { ipcRenderer } from "electron";

import type { GpuDrawingStatus } from "@shared/gpu-drawing";

export const gpuDrawingApi = {
  /** null before main decided (never, once a window exists). */
  status: (): Promise<GpuDrawingStatus | null> => ipcRenderer.invoke("gpuDrawing:status"),
  /** The notice after Codara turned the switch off was shown; it is not shown again. */
  noticeShown: (): Promise<void> => ipcRenderer.invoke("gpuDrawing:noticeShown"),
  /** A browser tab came on screen or left it: main samples its page's CPU only while it is on. */
  watchTab: (tabId: string, shown: boolean): Promise<void> =>
    ipcRenderer.invoke("cpuDrawingHint:watch", tabId, shown),
  /** The heavy-page line was closed: it never shows again. */
  dismissTabHint: (): Promise<void> => ipcRenderer.invoke("cpuDrawingHint:dismiss"),
  /** Main found a tab on screen heavy to draw without the graphics card. */
  onTabHint: (listener: (tabId: string) => void): (() => void) => {
    const wrapped = (_event: unknown, payload: { tabId?: unknown }): void => {
      if (typeof payload?.tabId === "string") listener(payload.tabId);
    };
    ipcRenderer.on("cpuDrawingHint:show", wrapped);
    return () => ipcRenderer.removeListener("cpuDrawingHint:show", wrapped);
  },
};
