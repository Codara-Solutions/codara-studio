// Stringified into the browser guest. Keep all dependencies inside this factory.
// "The page" is the document, its open shadow roots and its same-origin
// frames. Boxes and points are in the top viewport's coordinates, as input
// events take them. A frame of another origin is never read.
export function createPreviewDOM() {
  type State = { prefix: string; next: number; refs: Map<string, Element>; ids: WeakMap<Element, string>; marks: Map<string, string> };
  type Root = Document | ShadowRoot;
  type Box = { x: number; y: number; width: number; height: number };
  const host = window as unknown as { __codaraPreviewDOM?: State };
  const state = host.__codaraPreviewDOM ??= {
    // Short, as every control in an outline carries it; random, so a reference from another page never fits this one.
    prefix: (crypto.getRandomValues(new Uint32Array(1))[0] % 36 ** 4).toString(36).padStart(4, "0"), next: 0, refs: new Map(), ids: new WeakMap(), marks: new Map(),
  };
  for (const [id, el] of state.refs) if (!el.isConnected) state.refs.delete(id);
  for (const id of state.marks.keys()) {
    if (state.marks.size <= 4000) break;
    state.marks.delete(id);
  }

  /** instanceof against the element's own window: a frame's input is not one of the top window's. */
  function is<K extends "HTMLElement" | "HTMLInputElement" | "HTMLTextAreaElement" | "HTMLSelectElement" | "HTMLOptGroupElement">(el: unknown, name: K): el is InstanceType<(typeof globalThis)[K]> {
    const view = ((el as Node | null)?.ownerDocument?.defaultView ?? window) as unknown as typeof globalThis;
    return el instanceof view[name];
  }
  /** The document inside a frame of the same origin, or null. */
  function frame(el: Element): Document | null {
    return /^I?FRAME$/.test(el.tagName) ? (el as HTMLIFrameElement).contentDocument : null;
  }
  /** The parent as rendered: through a slot, out of a shadow root, out of a frame. */
  function parent(el: Element): Element | null {
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode() as Root;
    if ("host" in root) return root.host;
    return el.ownerDocument === document ? null : el.ownerDocument.defaultView?.frameElement ?? null;
  }
  function within(outer: Element, inner: Element | null): boolean {
    for (let node = inner; node; node = parent(node)) if (node === outer) return true;
    return false;
  }
  /** The shadow roots and same-origin frame documents under a root, at any depth. */
  function roots(root: ParentNode = document, out: Root[] = []): Root[] {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      const inner = el.shadowRoot ?? frame(el);
      if (inner) roots(inner, (out.push(inner), out));
    }
    return out;
  }
  function deep(selector: string): Element[] {
    return [document, ...roots()].flatMap((root) => Array.from(root.querySelectorAll(selector)));
  }
  /** What a selector matches: the document's own elements first, those in components and frames when it has none. */
  function all(selector: string): Element[] {
    const own = Array.from(document.querySelectorAll(selector));
    return own.length ? own : deep(selector);
  }
  const clean = (text: string) => text.replace(/[\s\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, " ").trim();
  /** An element's text as shown, with what a component's slots take in. */
  function text(el: Element): string {
    return clean((el as HTMLElement).innerText ?? el.textContent ?? "") ||
      clean(Array.from(el.querySelectorAll("slot")).flatMap((slot) => slot.assignedNodes({ flatten: true })).map((node) => node.textContent).join(" "));
  }

  // What tells a control from the page's others: itself, and the text around
  // it up to four levels, so "Remove" on Ann's row never stands in for Bob's.
  function mark(el: Element): string {
    const own = [el.tagName, ...["type", "name", "role", "href", "aria-label", "placeholder", "title"].map((name) => el.getAttribute(name) ?? "")];
    let node: Element | null = el;
    for (let level = 0; node && node.tagName !== "BODY" && level < 5; level += 1, node = parent(node)) {
      const walker = el.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let found = "";
      while (found.length < 300 && walker.nextNode()) found += walker.currentNode.nodeValue;
      own.push(clean(found));
    }
    return own.join("\n");
  }
  function ref(el: Element): string {
    let id = state.ids.get(el);
    if (!id) {
      id = `@${state.prefix}-${++state.next}`;
      state.ids.set(el, id);
    }
    state.refs.set(id, el);
    state.marks.set(id, mark(el));
    return id;
  }
  /** The control a page drew again in place of a referenced one: only when exactly one has the same mark. */
  function redrawn(id: string): Element | null {
    const known = state.marks.get(id);
    if (!known) return null;
    const same = deep(known.slice(0, known.indexOf("\n")).toLowerCase()).filter((el) => mark(el) === known);
    if (same.length !== 1) return null;
    state.refs.set(id, same[0]);
    if (!state.ids.has(same[0])) state.ids.set(same[0], id);
    return same[0];
  }
  function find(selector: string, allowDetached = false): HTMLElement | null {
    if (selector.startsWith("@")) {
      const el = state.refs.get(selector);
      if (el?.isConnected) return el as HTMLElement;
      if (allowDetached) return null;
      const again = redrawn(selector);
      if (!again) throw new Error(`Stale element reference ${selector}. Take a new snapshot.`);
      return again as HTMLElement;
    }
    const matches = all(selector);
    if (matches.length > 1) throw new Error(`Ambiguous selector ${JSON.stringify(selector)} matches ${matches.length} elements. Use a reference from a snapshot.`);
    return (matches[0] as HTMLElement | undefined) ?? null;
  }

  // One lookup per turn: a snapshot asks about every element of the page.
  let modal: Element | null | undefined;
  function visible(el: Element): boolean {
    if (modal === undefined) {
      modal = Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? null;
      queueMicrotask(() => { modal = undefined; });
    }
    if (modal && !within(modal, el)) return false;
    for (let node: Element | null = el; node;) {
      if (node.closest('[inert], [aria-hidden="true"]')) return false;
      const style = getComputedStyle(node);
      if (style.visibility === "hidden" || style.visibility === "collapse" || !(node.getClientRects().length || (node !== el && style.display === "contents"))) return false;
      const root = node.getRootNode() as Root;
      node = "host" in root ? root.host : node.ownerDocument === document ? null : node.ownerDocument.defaultView?.frameElement ?? null;
    }
    return true;
  }
  /** Where the element's own viewport starts in the top one. */
  function offset(el: Element): { x: number; y: number } {
    const at = { x: 0, y: 0 };
    for (let outer = el.ownerDocument === document ? null : el.ownerDocument.defaultView?.frameElement; outer; outer = outer.ownerDocument === document ? null : outer.ownerDocument.defaultView?.frameElement) {
      const rect = outer.getBoundingClientRect();
      at.x += rect.left + outer.clientLeft;
      at.y += rect.top + outer.clientTop;
    }
    return at;
  }
  function box(el: Element): Box {
    const rect = el.getBoundingClientRect();
    const at = offset(el);
    return { x: rect.left + at.x, y: rect.top + at.y, width: rect.width, height: rect.height };
  }
  /** The topmost element at a point of the top viewport. */
  function hit(x: number, y: number): Element | null {
    let el = document.elementFromPoint(x, y);
    while (el) {
      const inner: Root | null = el.shadowRoot ?? frame(el);
      if (!inner) break;
      const at = "host" in inner ? offset(el) : offset(inner.documentElement);
      const found: Element | null = inner.elementFromPoint(x - at.x, y - at.y);
      if (!found || found === el) break;
      el = found;
    }
    return el;
  }

  let spot: { el: Element; x: number; y: number } | null = null;
  /** Where to press an element: the spot ready() found free, or its middle within the viewport. */
  function point(el: Element, across = 0.5, down = 0.5) {
    if (spot?.el === el && across === 0.5 && down === 0.5) return { x: spot.x, y: spot.y };
    let area = box(el);
    // The middle of a link broken over two lines is on neither.
    const pieces = Array.from(el.getClientRects());
    if (pieces.length > 1) {
      const at = offset(el);
      const widest = pieces.reduce((best, piece) => (piece.width > best.width ? piece : best));
      area = { x: widest.left + at.x, y: widest.top + at.y, width: widest.width, height: widest.height };
    }
    const left = Math.max(0, area.x);
    const top = Math.max(0, area.y);
    return {
      x: left + (Math.min(innerWidth, area.x + area.width) - left) * across,
      y: top + (Math.min(innerHeight, area.y + area.height) - top) * down,
    };
  }
  /** What lies over an element, and the controls it offers, for the agent to decide on. */
  function coverer(el: Element, over: Element): string {
    let top = over;
    for (let up = parent(top); up && !within(up, el); up = parent(up)) top = up;
    const said = text(top).slice(0, 60);
    const controls = Array.from(top.querySelectorAll('button, a[href], [role="button"]')).filter((control) => visible(control)).slice(0, 3)
      .map((control) => `${JSON.stringify(text(control).slice(0, 40) || clean(control.getAttribute("aria-label") ?? ""))} (${ref(control)})`);
    return `covered by ${top.tagName.toLowerCase()}${top.id ? `#${clean(top.id).slice(0, 40)}` : ""}${said ? ` ${JSON.stringify(said)}` : ""}` +
      (controls.length ? `, which has ${controls.join(", ")}. Deal with it first if the task allows` : "");
  }
  /** Finds a free spot on an element: its middle, or beside it when a badge or a bar covers that. Else what covers it. */
  function press(el: Element): Element | null {
    const labels: Element[] = is(el, "HTMLInputElement") ? Array.from(el.labels ?? []) : [];
    const area = box(el);
    if (area.x + area.width <= 0 || area.y + area.height <= 0 || area.x >= innerWidth || area.y >= innerHeight) return null;
    let over: Element | null = null;
    for (const [across, down] of [[0.5, 0.5], [0.15, 0.5], [0.85, 0.5], [0.5, 0.2], [0.5, 0.8]]) {
      const at = point(el, across, down);
      const found = hit(at.x, at.y);
      if (found && (within(el, found) || labels.some((label) => within(label, found)))) {
        spot = { el, ...at };
        return null;
      }
      over ??= found;
    }
    return over;
  }
  async function ready(selector: string, timeoutMs = 1500): Promise<HTMLElement> {
    const deadline = Date.now() + Math.min(10_000, Math.max(0, timeoutMs));
    let reason = "not found";
    spot = null;
    do {
      let el = find(selector);
      // A styled checkbox hides the real one: its label is what a person presses.
      if (el && !visible(el) && is(el, "HTMLInputElement") && /^(checkbox|radio)$/.test(el.type) && !el.disabled) {
        el = Array.from(el.labels ?? []).find((label) => visible(label)) ?? el;
      }
      if (el && visible(el)) {
        if (el.matches(':disabled, [aria-disabled="true"]')) reason = "disabled";
        else {
          // Pressed where it is when it can be: scrolling moves the user's page, and makes a virtual list draw its rows again.
          let over = press(el);
          if (spot) return el;
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          over = press(el);
          if (spot) return el;
          reason = over ? coverer(el, over) : "outside the viewport";
        }
      } else if (el) reason = "hidden or inert (a menu may have to be opened first, by a click or a hover)";
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (true);
    throw new Error(`Cannot interact with ${selector}: ${reason}. Take a new snapshot.`);
  }
  return { ref, find, all, deep, roots, frame, parent, is, text, visible, ready, point, box, offset };
}
