/** The ids of the secrets an agent still waits for. One saved before a restart is not among them. */
export const openSecretIds = new Set<string>();

// Ends by itself, in case the window reloads while the user types.
const HELD_MAX_MS = 15 * 60_000;
let heldUntil = 0;

/** The user is typing a secret in the main window: no new window may take the keyboard. */
export const secretIsTyped = (): boolean => Date.now() < heldUntil;
export function setSecretHeld(held: boolean): void {
  heldUntil = held ? Date.now() + HELD_MAX_MS : 0;
}
