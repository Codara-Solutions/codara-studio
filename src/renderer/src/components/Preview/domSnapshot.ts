import type { createPreviewDOM } from "@shared/preview-dom";
import type { createPreviewNames } from "@shared/preview-names";

// Executed in the guest, with the factories passed explicitly across the boundary.
export function snapshotProbe(
  opts: { mode: string; maxBytes: number; selector?: string | null; since?: string | null },
  createDOM: typeof createPreviewDOM,
  createNames: typeof createPreviewNames,
) {
  const dom = createDOM();
  const names = createNames();
  const encoder = new TextEncoder();
  const limit = Number.isFinite(opts.maxBytes) ? Math.max(1, Math.min(100_000, Math.floor(opts.maxBytes))) : 12_000;
  const OPTIONS_MAX = 20;
  const lines: string[] = [];
  let bytes = 0;
  let truncated = false;
  // Something on the page has no outline of its own: a canvas, another site's frame, a closed component.
  let opaque = false;
  const clean = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
  function add(line: string) {
    const size = encoder.encode((lines.length ? "\n" : "") + line).length;
    if (bytes + size > limit) { truncated = true; return; }
    lines.push(line);
    bytes += size;
  }
  /** What an element shows inside: its frame's page, its component's parts, what a slot takes in, or its children. */
  function inside(el: Element): Element[] {
    const frame = dom.frame(el);
    if (frame) return frame.body ? [frame.body] : [];
    const assigned = el.tagName === "SLOT" ? (el as HTMLSlotElement).assignedElements() : [];
    return assigned.length ? assigned : Array.from((el.shadowRoot ?? el).children);
  }
  const CONTROLS = "a[href], button, input, textarea, select, summary, [contenteditable=\"true\"], [tabindex], " +
    "button link checkbox radio tab switch textbox searchbox combobox option menuitem menuitemcheckbox menuitemradio treeitem slider spinbutton".split(" ").map(role => `[role="${role}"]`).join(", ");
  function walk(el: Element, depth: number, pressable = false) {
    if (truncated || /^(SCRIPT|STYLE|NOSCRIPT|META|LINK|OPTION|OPTGROUP)$/.test(el.tagName) ||
        el.matches("[inert], [aria-hidden=\"true\"]")) return;
    const style = getComputedStyle(el);
    if (style.display === "none") return;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || ({ a: "link", button: "button", select: "combobox", textarea: "textbox",
      h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
      dialog: "dialog", th: "columnheader", td: "cell", tr: "row", table: "table", li: "listitem", img: "image",
      summary: "button", iframe: "frame", canvas: "canvas" } as Record<string, string>)[tag] ||
      (tag === "input" ? ({ checkbox: "checkbox", radio: "radio", range: "slider", button: "button",
        submit: "button", reset: "button", image: "button", number: "spinbutton", search: "searchbox" } as Record<string, string>)[(el as HTMLInputElement).type] || "textbox" : "");
    // A div with a click handler says so only by its cursor.
    const plain = !role && !pressable && style.cursor === "pointer" && !el.querySelector(CONTROLS) && dom.text(el) !== "";
    const control = plain || el.matches(CONTROLS);
    const labelledBy = (el.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => id && (el.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent).filter(Boolean).join(" ");
    const labels = "labels" in el ? Array.from((el as HTMLInputElement).labels ?? []).map(label => {
      const clone = label.cloneNode(true) as Element;
      clone.querySelectorAll("input, select, textarea, button").forEach(node => node.remove());
      return clone.textContent;
    }).join(" ") : "";
    const slot = tag === "slot";
    const texts = slot ? (el as HTMLSlotElement).assignedNodes() : el.shadowRoot ? [] : Array.from(el.childNodes);
    const ownText = texts.filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(" ");
    // Focusable containers (dialogs, panels, tables) still expose their children.
    const leaf = /^(a|button|input|textarea|select|summary|img|canvas|h[1-6])$/.test(tag) ||
      el.matches("[contenteditable=\"true\"], [role=\"button\"], [role=\"checkbox\"], [role=\"link\"], [role=\"tab\"], [role=\"switch\"], [role=\"textbox\"], [role=\"option\"], [role=\"radio\"]") || plain;
    const ownName = clean(el.getAttribute("aria-label") || labelledBy || labels || el.getAttribute("alt") || el.getAttribute("title") || (tag === "input" && role === "button" ? (el as HTMLInputElement).value : "") ||
      (leaf ? dom.text(el) : ownText));
    // An icon-only link or button is named by its icon, or by where it goes.
    const name = ownName || (control && leaf ? names.fallbackName(el) : "");
    const target = tag === "a" ? names.linkTarget(el) : null;
    let emitted = false;
    // Parts a page's script cannot look into: named by where they are, to be seen in a screenshot.
    const sealed = tag === "canvas" || (tag === "iframe" && !dom.frame(el)) || (tag.includes("-") && !el.shadowRoot && !el.firstElementChild && !name);
    const at = sealed ? dom.box(el) : null;
    if (at && (at.width < 5 || at.height < 5)) return;
    // An unnamed list item or cell says nothing; what is in it follows. A slot has no box of its own.
    const said = name || control || at || !/^(listitem|cell|columnheader)$/.test(role);
    if (said && (role || control || at || (name && tag !== "label")) && dom.visible(slot ? dom.parent(el) ?? el : el)) {
      const parts = [role || (control ? "control" : at ? tag : "text")];
      if (control) parts.push(dom.ref(el));
      if (el.id) parts.push(`#${el.id}`);
      if (name) parts.push(JSON.stringify(name.slice(0, 300)));
      if (dom.is(el, "HTMLInputElement") || dom.is(el, "HTMLTextAreaElement") || dom.is(el, "HTMLSelectElement")) {
        parts.push(`value=${JSON.stringify(dom.is(el, "HTMLInputElement") && el.type === "password" ? "[redacted]" : el.value)}`);
        if (dom.is(el, "HTMLInputElement") && /^(checkbox|radio)$/.test(el.type)) parts.push(`checked=${el.checked}`);
        if ("readOnly" in el && el.readOnly) parts.push("readonly");
      }
      for (const attr of ["aria-expanded", "aria-checked", "aria-selected", "aria-busy"]) {
        if (el.hasAttribute(attr)) parts.push(`${attr.slice(5)}=${el.getAttribute(attr)}`);
      }
      if (el.matches(":disabled, [aria-disabled=\"true\"]")) parts.push("disabled");
      // Every option of a country list would push the page out of the outline.
      if (dom.is(el, "HTMLSelectElement")) parts.push(`options=${JSON.stringify(Array.from(el.options).slice(0, OPTIONS_MAX).map(option => ({
        value: option.value, label: option.label,
        ...(option.disabled || (dom.is(option.parentElement, "HTMLOptGroupElement") && option.parentElement.disabled) ? { disabled: true } : {}),
      })))}${el.options.length > OPTIONS_MAX ? ` and ${el.options.length - OPTIONS_MAX} more (codara_preview_type takes any label)` : ""}`);
      if (target) parts.push(`-> ${target.length > 160 ? `${target.slice(0, 160)}...` : target}`);
      if (at) {
        parts.push(`at ${Math.round(at.x)},${Math.round(at.y)} ${Math.round(at.width)}x${Math.round(at.height)}`);
        opaque = true;
      }
      add("  ".repeat(depth) + parts.join(" "));
      emitted = true;
    }
    if (!leaf) for (const child of inside(el)) walk(child, depth + (emitted ? 1 : 0), pressable || style.cursor === "pointer");
  }
  const root = opts.selector ? dom.find(opts.selector) : Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.body;
  if (!root) throw new Error(`Snapshot scope not found: ${opts.selector}`);
  walk(root, 0);
  type Previous = { id: string; scope: string; lines: string[]; truncated: boolean };
  const host = window as unknown as { __codaraPreviewSnapshot?: Previous };
  const previous = host.__codaraPreviewSnapshot;
  const scope = opts.selector ?? "";
  const id = Array.from(crypto.getRandomValues(new Uint32Array(2)), value => value.toString(36)).join("-");
  host.__codaraPreviewSnapshot = { id, scope, lines, truncated };
  const hint = [
    truncated ? "Cut short: read a part with selector, look for one thing with codara_preview_find, or raise maxBytes." : "",
    opaque ? "Lines with \"at x,y WxH\" cannot be read as text: look with codara_preview_screenshot and click there by x and y." : "",
  ].filter(Boolean).join(" ");
  const base = { url: location.href, title: document.title, mode: opts.mode, snapshotId: id, truncated, ...(hint ? { hint } : {}) };
  if (opts.since && previous?.id === opts.since && previous.scope === scope && !previous.truncated && !truncated) {
    // Include position in the diff so repeated text and reordering remain observable.
    const before = new Set(previous.lines.map((line, i) => `${i + 1}: ${line}`));
    const after = new Set(lines.map((line, i) => `${i + 1}: ${line}`));
    const changes = [...before].filter(line => !after.has(line)).map(line => `- ${line}`)
      .concat([...after].filter(line => !before.has(line)).map(line => `+ ${line}`)).join("\n");
    const diff = changes || "(unchanged)";
    if (encoder.encode(diff).length < bytes) return { ...base, diff: true, snapshot: diff };
  }
  return { ...base, diff: false, snapshot: lines.join("\n") };
}
