// Touch input for a tab whose emulation has touch on. Chromium could turn
// mouse input into touch by itself (Emulation.setEmitTouchEventsForMouse),
// but that also draws the user's own pointer as a touch circle over all of
// Codara's window, and it stays after the tab is gone. So the input tools
// make the touch themselves: on a tab of the user's Chrome over
// Input.dispatchTouchEvent (a tap is a touchStart and a touchEnd at one
// point, and Chromium makes the click from them, as on a phone); on a Codara
// tab as page events (fingerProbe in domActions.ts), because Chromium does
// not deliver protocol touch input to a <webview> guest.

import type { CdpSession } from "./cdp-session";
import { currentEmulation } from "./emulation";

/** One protocol mouse event, as Input.dispatchMouseEvent takes it. */
export type MouseStep = Record<string, unknown> & { type: string; x?: number; y?: number };

/** Whether the tab's emulation makes it a touch device. */
export function touchEmulated(session: CdpSession): boolean {
  return currentEmulation({ session }).touch === true;
}

function touchParams(type: string, at: { x?: unknown; y?: unknown } | null, modifiers: number): Record<string, unknown> {
  // touchEnd names the fingers still down: none.
  const touchPoints = at ? [{ x: Number(at.x ?? 0), y: Number(at.y ?? 0), id: 0 }] : [];
  return { type, touchPoints, modifiers };
}

/**
 * The protocol events for mouse steps on a touch device: a left press is
 * touchStart, a move while pressed touchMove, the release touchEnd. A move
 * with no press is a hover, which a touch screen does not have, so it is
 * dropped; a wheel, a right or middle button and anything else stay mouse
 * events.
 */
export function touchStepsFor(steps: readonly MouseStep[]): Array<{ method: string; params: Record<string, unknown> }> {
  const out: Array<{ method: string; params: Record<string, unknown> }> = [];
  let down = false;
  for (const step of steps) {
    const modifiers = typeof step.modifiers === "number" ? step.modifiers : 0;
    const left = step.button === undefined || step.button === "left";
    if (step.type === "mousePressed" && left) {
      out.push({ method: "Input.dispatchTouchEvent", params: touchParams("touchStart", step, modifiers) });
      down = true;
    } else if (step.type === "mouseMoved") {
      if (down) out.push({ method: "Input.dispatchTouchEvent", params: touchParams("touchMove", step, modifiers) });
    } else if (step.type === "mouseReleased" && left) {
      // An "up" on its own still lifts a finger an earlier "down" left on the page.
      out.push({ method: "Input.dispatchTouchEvent", params: touchParams("touchEnd", null, modifiers) });
      down = false;
    } else {
      out.push({ method: "Input.dispatchMouseEvent", params: step });
    }
  }
  return out;
}

/** Plays mouse steps on the tab as touch (see touchStepsFor). */
export async function playAsTouch(session: CdpSession, steps: readonly MouseStep[]): Promise<void> {
  for (const { method, params } of touchStepsFor(steps)) await session.send(method, params);
}
