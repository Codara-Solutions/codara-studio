import type { createPreviewDOM } from "@shared/preview-dom";

// Stringified into the guest; the DOM factory is passed explicitly.

/**
 * Where an action is about to land, so the agent's cursor can get there
 * first. One look, no waiting: when the element is not ready yet the cursor
 * stays put and the action itself waits for it and reports why it failed.
 */
export async function locateProbe(opts: { selector: string }, createDOM: typeof createPreviewDOM) {
  try {
    const dom = createDOM();
    const el = await dom.ready(opts.selector, 0);
    const rect = el.getBoundingClientRect();
    return { ...dom.point(el), box: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } };
  } catch {
    return null;
  }
}

/**
 * One finger on a page that emulates touch, played as the page's own events:
 * pointer events of type touch and touch events, and for a tap the mouse
 * events and the click a phone sends after them. Chromium takes no protocol
 * touch input for a Codara tab (a <webview> guest), and its mouse-to-touch
 * switch turns the user's own pointer into a touch circle, so the events are
 * made here. Between the steps of a swipe the finger waits on window. A page
 * that cancels touchstart or touchend gets no mouse events and no click, as
 * on a phone.
 */
export function fingerProbe(step: { type: "start" | "move" | "end" | "cancel"; x: number; y: number; click?: boolean }, at?: Element | null) {
  const host = window as unknown as { __codaraFinger?: { target: Element; prevented: boolean } };
  const { x, y } = step;
  if (step.type === "start") host.__codaraFinger = { target: at ?? document.elementFromPoint(x, y) ?? document.body, prevented: false };
  const finger = host.__codaraFinger;
  if (!finger) return { ok: false, clicked: false, error: "No finger is on the page: a swipe begins with a press." };
  const target = finger.target;
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y };
  const pointer = (type: string, pressure: number) => target.dispatchEvent(new PointerEvent(type, {
    ...base, pointerId: 1, pointerType: "touch", isPrimary: true, width: 1, height: 1, pressure,
    button: type === "pointermove" ? -1 : 0, buttons: pressure ? 1 : 0,
  }));
  const touch = typeof Touch === "function" && typeof TouchEvent === "function"
    ? new Touch({ identifier: 1, target, clientX: x, clientY: y, screenX: x, screenY: y, pageX: x + scrollX, pageY: y + scrollY })
    : null;
  const touchEvent = (type: string, down: boolean) => !touch || target.dispatchEvent(new TouchEvent(type, {
    ...base, touches: down ? [touch] : [], targetTouches: down ? [touch] : [], changedTouches: [touch],
  }));
  let clicked = false;
  if (step.type === "start") {
    pointer("pointerdown", 0.5);
    finger.prevented = !touchEvent("touchstart", true);
  } else if (step.type === "move") {
    pointer("pointermove", 0.5);
    touchEvent("touchmove", true);
  } else if (step.type === "end") {
    delete host.__codaraFinger;
    pointer("pointerup", 0);
    const ended = touchEvent("touchend", false);
    if (step.click && ended && !finger.prevented) {
      const mouse = { ...base, button: 0 };
      target.dispatchEvent(new MouseEvent("mousedown", mouse));
      target.dispatchEvent(new MouseEvent("mouseup", mouse));
      if (target instanceof HTMLElement) target.click();
      else target.dispatchEvent(new MouseEvent("click", mouse));
      clicked = true;
    }
  } else {
    delete host.__codaraFinger;
    pointer("pointercancel", 0);
    touchEvent("touchcancel", false);
  }
  return { ok: true, clicked, tag: target.tagName.toLowerCase() };
}

export async function clickProbe(
  opts: { selector: string; watch?: boolean; touch?: boolean },
  createDOM: typeof createPreviewDOM,
  finger?: typeof fingerProbe,
) {
  const dom = createDOM();
  const el = await dom.ready(opts.selector);
  const { x, y } = dom.point(el);
  if (opts.watch) {
    // Counts what the click changes, so the result can say so
    // (CHANGES_STOP_EXPRESSION reads and stops it). It stops itself if never read.
    const host = window as unknown as { __codaraChanges?: { stop: () => number } };
    host.__codaraChanges?.stop();
    let changes = 0;
    const observer = new MutationObserver((records) => { changes += records.length; });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const timer = setTimeout(() => observer.disconnect(), 5_000);
    host.__codaraChanges = {
      stop() {
        observer.disconnect();
        clearTimeout(timer);
        delete host.__codaraChanges;
        return changes;
      },
    };
  }
  const opts2 = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 } as MouseEventInit;
  if (opts.touch && finger) {
    // The tab emulates a touch device: a click is a tap.
    finger({ type: "start", x, y }, el);
    const tap = finger({ type: "end", x, y, click: true });
    return { ok: true, tag: el.tagName.toLowerCase(), x, y, touch: true, ...(tap.clicked ? {} : { clicked: false }) };
  }
  el.dispatchEvent(new PointerEvent("pointerdown", opts2 as PointerEventInit));
  el.dispatchEvent(new MouseEvent("mousedown", opts2));
  el.dispatchEvent(new PointerEvent("pointerup", opts2 as PointerEventInit));
  el.dispatchEvent(new MouseEvent("mouseup", opts2));
  if (typeof el.click === "function") el.click();
  else el.dispatchEvent(new MouseEvent("click", opts2));
  return { ok: true, tag: el.tagName.toLowerCase(), x, y };
}

export async function typeProbe(opts: { selector: string; text: string; clearFirst: boolean }, createDOM: typeof createPreviewDOM) {
  const dom = createDOM();
  const el = await dom.ready(opts.selector);
  const point = dom.point(el);
  if (el instanceof HTMLSelectElement) {
    if (el.disabled) return { ok: false, error: "select is disabled" };
    if (el.multiple) return { ok: false, error: "multiple selection is not supported by type" };
    const option = Array.from(el.options).find((option) => option.value === opts.text);
    if (!option) return { ok: false, error: `select has no option with value: ${opts.text}` };
    if (option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled)) {
      return { ok: false, error: "select option is disabled" };
    }
    el.focus();
    el.value = option.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: el.value, ...point };
  }
  if (el instanceof HTMLInputElement && /^(file|checkbox|radio|button|submit|reset|image|range|color)$/.test(el.type)) {
    return { ok: false, error: "Use click for buttons and toggles, or upload for file inputs." };
  }
  const input = el as HTMLInputElement | HTMLTextAreaElement;
  if (input.readOnly) return { ok: false, error: "element is readonly" };
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    // React tracks the instance setter; use the native setter before notifying it.
    const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
    setter.call(input, (opts.clearFirst ? "" : input.value) + opts.text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const value = input.type === "password" ? "•".repeat(input.value.length) : input.value.slice(0, 200);
    return { ok: true, value, ...point };
  } else if ((el as HTMLElement).isContentEditable) {
    if (opts.clearFirst) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    document.execCommand("insertText", false, opts.text);
    return { ok: true, value: (el.textContent ?? "").slice(0, 200), ...point };
  } else {
    return { ok: false, error: "element is not an input, textarea, or contentEditable" };
  }
}

export async function pressKeyProbe(opts: { key: string; selector: string | null }, createDOM: typeof createPreviewDOM) {
  const target = (opts.selector ? await createDOM().ready(opts.selector) : document.activeElement) as HTMLElement | null;
  const dispatchOn = target ?? document.body;
  const keyName = opts.key;
  const keyCodeMap: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Space: 32 };
  const keyCode = keyCodeMap[keyName] ?? (keyName.length === 1 ? keyName.charCodeAt(0) : 0);
  const init = { key: keyName === "Space" ? " " : keyName, code: keyName, keyCode, which: keyCode, bubbles: true, cancelable: true } as KeyboardEventInit;
  dispatchOn.dispatchEvent(new KeyboardEvent("keydown", init));
  dispatchOn.dispatchEvent(new KeyboardEvent("keypress", init));
  dispatchOn.dispatchEvent(new KeyboardEvent("keyup", init));
  return { ok: true, target: dispatchOn?.tagName?.toLowerCase?.() ?? null };
}
