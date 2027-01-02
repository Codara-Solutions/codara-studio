// The keyboard while the user types a secret (chat-visuals/SecretPrompt.tsx).
// An agent can move tabs and focus, and then the rest of the secret would land
// in a pane or page it reads. So from the moment the field has focus until the
// user acts (a click elsewhere, Tab, Escape, a shortcut, Save or Skip):
// - focus that moves by itself goes back to the field, or nowhere when the
//   field is out of sight, and keys typed then are dropped;
// - agents' tab switches are refused (terminalRpc.ts);
// - pages agents drew are unloaded (useVisualFrame.ts): one that takes focus
//   again and again would get most of the keys, whatever is done here after it.
// A box that ends or vanishes under the user's hands keeps this up only until
// they pause.

import type { SecretHeld } from "@shared/secret-request";

const PAUSE_MS = 5_000;
const TYPED = ["keydown", "keypress", "beforeinput", "paste"] as const;

export const SECRET_HELD = "The user is typing a secret, so nothing may move the screen now. Nothing was changed. Try again in a moment.";

let field: HTMLInputElement | null = null;
let pause: number | undefined;
let reclaiming = false;
const listeners = new Set<() => void>();
const boxes = new Set<Element>();
let told: SecretHeld = null;

export const secretFieldHeld = (): boolean => field !== null;

export function onSecretHold(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A box that takes a secret came on screen, or left it. */
export function secretBoxShown(box: Element, shown: boolean): void {
  if (shown) boxes.add(box);
  else boxes.delete(box);
  tellMain();
}

function tellMain(): void {
  const held = field ? "typed" : boxes.size ? "shown" : null;
  if (held === told) return;
  told = held;
  void window.spark?.chatVisuals?.holdSecret?.(held);
}

export function holdSecretField(input: HTMLInputElement): void {
  window.clearTimeout(pause);
  pause = undefined;
  if (field === input) return;
  const first = !field;
  field = input;
  if (first) listen(true);
}

/** The user did something else, or answered. */
export function releaseSecretField(): void {
  if (!field) return;
  window.clearTimeout(pause);
  pause = undefined;
  field = null;
  listen(false);
}

/** The box ended by itself or is gone: the user may still be typing into it. */
export function endSecretField(input: HTMLInputElement): void {
  if (field === input) releaseAfterPause();
}

function releaseAfterPause(): void {
  window.clearTimeout(pause);
  pause = window.setTimeout(releaseSecretField, PAUSE_MS);
}

function listen(on: boolean): void {
  const change = on ? "addEventListener" : "removeEventListener";
  for (const type of TYPED) window[change](type, onTyped, true);
  window[change]("pointerdown", onPointer, true);
  window[change]("focusin", onFocusMoved, true);
  // A frame that takes focus gives this page a blur and nothing else.
  window[change]("blur", onFocusLeft, true);
  // A click on a page inside a frame never reaches this one: it has to, to count (styles.css).
  document.documentElement.toggleAttribute("data-secret-held", on);
  tellMain();
  for (const listener of listeners) listener();
}

function onPointer(event: Event): void {
  if (event.isTrusted && event.target !== field) releaseSecretField();
}

function onFocusMoved(event: Event): void {
  if (event.target !== field) reclaim();
}

function onFocusLeft(): void {
  window.setTimeout(reclaim);
}

/** Whether the field has the focus again. */
function reclaim(): boolean {
  if (!field || reclaiming) return true;
  if (document.activeElement === field) return true;
  reclaiming = true;
  field.focus({ preventScroll: true });
  const back = document.activeElement === field;
  if (!back) {
    (document.activeElement as HTMLElement | null)?.blur();
    pause ?? releaseAfterPause();
  }
  reclaiming = false;
  return back;
}

function onTyped(event: Event): void {
  const key = event instanceof KeyboardEvent ? event : null;
  if (key?.type === "keydown" && key.isTrusted && (key.key === "Tab" || key.key === "Escape")) return releaseSecretField();
  if (pause !== undefined) releaseAfterPause();
  if (reclaim()) return;
  // Shortcuts are the user's own. AltGr types a character and also reads as Ctrl+Alt.
  if (key && (key.ctrlKey || key.metaKey) && !key.getModifierState("AltGraph")) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}
