// DevTools commands that take the whole app down when the page has no live
// renderer: Electron 43 follows a null view in the main process.

import type { WebContents } from "electron";

const NEEDS_RENDERER = new Set([
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setVisibleSize",
  "Input.synthesizeScrollGesture",
]);

/** `debugger.sendCommand`, refusing on a crashed page what would crash Electron. */
export function sendCdpCommand(wc: WebContents, method: string, params?: Record<string, unknown>): Promise<unknown> {
  if (NEEDS_RENDERER.has(method) && wc.isCrashed()) {
    return Promise.reject(new Error("the page crashed; reload it and try again"));
  }
  return wc.debugger.sendCommand(method, params);
}
