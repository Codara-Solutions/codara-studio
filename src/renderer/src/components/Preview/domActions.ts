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
    return { ...dom.point(el), box: dom.box(el) };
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
    // A component's or a frame's changes are not the document's.
    for (const root of new Set([document, el.ownerDocument, el.getRootNode()])) observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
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
  if (opts.touch && finger) {
    // The tab emulates a touch device: a click is a tap.
    finger({ type: "start", x, y }, el);
    const tap = finger({ type: "end", x, y, click: true });
    return { ok: true, tag: el.tagName.toLowerCase(), x, y, touch: true, ...(tap.clicked ? {} : { clicked: false }) };
  }
  // As a mouse makes them: over and move first (menus that open on hover),
  // out of components (composed), in the element's own window.
  const view = (el.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
  const start = dom.offset(el);
  const base = { bubbles: true, cancelable: true, composed: true, view, clientX: x - start.x, clientY: y - start.y, button: 0 };
  const pointer = (type: string, buttons: number) => el.dispatchEvent(new view.PointerEvent(type, { ...base, buttons, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  const mouse = (type: string, buttons: number) => el.dispatchEvent(new view.MouseEvent(type, { ...base, buttons, detail: buttons || type === "mouseup" ? 1 : 0 }));
  pointer("pointerover", 0);
  mouse("mouseover", 0);
  pointer("pointermove", 0);
  mouse("mousemove", 0);
  pointer("pointerdown", 1);
  // A press focuses what it lands on, unless the page keeps the focus where it is.
  if (mouse("mousedown", 1)) el.closest<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]')?.focus({ preventScroll: true });
  pointer("pointerup", 0);
  mouse("mouseup", 0);
  if (typeof el.click === "function") el.click();
  else (el as Element).dispatchEvent(new view.MouseEvent("click", { ...base, detail: 1 }));
  return { ok: true, tag: el.tagName.toLowerCase(), x, y };
}

/**
 * Give an element the text, or with `keys` only the focus and the caret, for
 * the browser's own text input to follow (answered as { insert: true }): a
 * rich editor keeps its own model and takes only what arrives as input.
 */
export async function typeProbe(opts: { selector: string; text: string; clearFirst: boolean; keys?: boolean }, createDOM: typeof createPreviewDOM) {
  const dom = createDOM();
  const el = await dom.ready(opts.selector);
  const point = dom.point(el);
  const view = (el.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
  if (dom.is(el, "HTMLSelectElement")) {
    if (el.disabled) return { ok: false, error: "select is disabled" };
    if (el.multiple) return { ok: false, error: "multiple selection is not supported by type" };
    const options = Array.from(el.options);
    const wanted = opts.text.trim().toLowerCase();
    const option = options.find((option) => option.value === opts.text) ?? options.find((option) => option.label.trim().toLowerCase() === wanted);
    if (!option) {
      const near = options.filter((option) => option.label.toLowerCase().includes(wanted));
      const some = (near.length ? near : options).slice(0, 10).map((option) => JSON.stringify(option.label.trim())).join(", ");
      return { ok: false, error: `select has no option with value or label: ${opts.text}. ${near.length ? "Close" : "It has"}: ${some}` };
    }
    if (option.disabled || (dom.is(option.parentElement, "HTMLOptGroupElement") && option.parentElement.disabled)) {
      return { ok: false, error: "select option is disabled" };
    }
    el.focus();
    el.value = option.value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: el.value, ...point };
  }
  if (dom.is(el, "HTMLInputElement") && /^(file|checkbox|radio|button|submit|reset|image)$/.test(el.type)) {
    return { ok: false, error: "Use click for buttons and toggles, or upload for file inputs." };
  }
  const input = el as HTMLInputElement | HTMLTextAreaElement;
  if (input.readOnly) return { ok: false, error: "element is readonly" };
  el.focus();
  if (dom.is(el, "HTMLInputElement") || dom.is(el, "HTMLTextAreaElement")) {
    // React tracks the instance setter; use the native setter before notifying it.
    const prototype = (dom.is(el, "HTMLInputElement") ? view.HTMLInputElement : view.HTMLTextAreaElement).prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
    const FORMATS: Record<string, string> = { date: "YYYY-MM-DD", time: "HH:MM", "datetime-local": "YYYY-MM-DDTHH:MM", month: "YYYY-MM", week: "YYYY-Www", color: "#rrggbb", range: "a number", number: "a number" };
    const format = dom.is(el, "HTMLInputElement") ? FORMATS[input.type] : undefined;
    const old = input.value;
    // These hold one value: more of it cannot be added to the end, except to a number.
    setter.call(input, (opts.clearFirst || (format && input.type !== "number") ? "" : old) + opts.text);
    if (format && opts.text && (input.type === "color" ? input.value !== opts.text.toLowerCase() : !input.value || (input.type === "range" && Number.isNaN(Number(opts.text))))) {
      setter.call(input, old);
      return { ok: false, error: `This ${input.type} field takes ${format}, not ${JSON.stringify(opts.text.slice(0, 40))}; it still holds ${JSON.stringify(old)}.` };
    }
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const value = input.type === "password" ? "•".repeat(input.value.length) : input.value.slice(0, 200);
    return { ok: true, value, ...point };
  } else if ((el as HTMLElement).isContentEditable) {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    if (!opts.clearFirst) range.collapse(false);
    const root = el.getRootNode() as unknown as { getSelection?: () => Selection | null };
    const selection = root.getSelection?.() ?? view.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    // An editor hears of the new caret in a task of its own; a timer would wait a second in a background tab.
    await new Promise<void>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => (port1.close(), resolve());
      port2.postMessage(null);
    });
    if (opts.keys && opts.text) return { ok: true, insert: true, ...point };
    if (opts.text) {
      // Announced as typing is: an editor that handles it itself cancels it.
      const typed = el.dispatchEvent(new view.InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: opts.text }));
      if (typed) el.ownerDocument.execCommand("insertText", false, opts.text);
    }
    else if (opts.clearFirst) el.ownerDocument.execCommand("delete");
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
