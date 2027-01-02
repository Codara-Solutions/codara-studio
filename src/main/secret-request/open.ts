import type { WebContents } from "electron";
import type { SecretHeld } from "@shared/secret-request";

/** The ids of the secrets an agent still waits for. One saved before a restart is not among them. */
export const openSecretIds = new Set<string>();

let held: SecretHeld = null;

/** A box for a secret is on screen in the main window: no new window may take the keyboard. */
export const secretIsAsked = (): boolean => held !== null;
export function setSecretHeld(now: unknown): void {
  held = now === "typed" || now === "shown" ? now : null;
}

/**
 * Keys never reach a page inside the main window while a secret is asked for.
 * The renderer unloads those pages once the field has focus. This covers the
 * moments before, when a busy window has not yet handled the click on it.
 */
export function keepKeysFromFrames(contents: WebContents): void {
  contents.on("before-input-event", (event) => {
    if (held && contents.focusedFrame?.parent) event.preventDefault();
  });
  // The box that set it is gone.
  contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) held = null;
  });
}
