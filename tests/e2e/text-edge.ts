import type { Page } from "@playwright/test";

// Measures how close each visible piece of text sits to the inner edge of the
// surface it is drawn on (DESIGN.md, "Room around text"). For every text node
// in a scope it finds the nearest ancestor that is a surface (it paints a
// background, border or shadow of its own, also through a ::before or ::after
// laid over it; it scrolls; or it is a control with a box, which shows one on
// hover and focus) and measures the gap between the text's drawn box and that
// surface's inner edge. Text cut by an ancestor that clips without an ellipsis
// is reported too.

export const ROW_MIN = 8;
export const CHIP_MIN = 4;
export const CHIP_V_MIN = 0;

export type Side = "left" | "right" | "top" | "bottom" | "cut";

export interface Offender {
  area: string;
  surface: string;
  selector: string;
  text: string;
  side: Side;
  gap: number;
  min: number;
}

export interface Area {
  name: string;
  selector: string;
}

interface MeasureArgs {
  scope: string;
  areas: Area[];
  rowMin: number;
  chipMin: number;
  chipVMin: number;
  all: boolean;
}

// Runs in the page: no closures over test code.
function measureInPage(args: MeasureArgs): Offender[] {
  const out: Offender[] = [];
  const num = (value: string) => parseFloat(value) || 0;
  const clear = (color: string) =>
    !color || color === "transparent" || /,\s*0\)$/.test(color) || /\/\s*0\)$/.test(color);
  const paints = (style: CSSStyleDeclaration) => {
    if (!clear(style.backgroundColor) || style.backgroundImage !== "none") return true;
    if (style.boxShadow && style.boxShadow !== "none") return true;
    // A rule above or below (a divider between rows) draws no side edge.
    for (const side of ["right", "left"] as const) {
      const width = num(style.getPropertyValue(`border-${side}-width`));
      const kind = style.getPropertyValue(`border-${side}-style`);
      const color = style.getPropertyValue(`border-${side}-color`);
      if (width > 0 && kind !== "none" && kind !== "hidden" && !clear(color)) return true;
    }
    return false;
  };
  // What paints only under the pointer is a surface too: a row's hover band
  // is the edge the text is seen against. Read from the style sheets, with
  // :hover taken out of each selector.
  const hoverSelectors: string[] = [];
  const readRules = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule) {
        if (!rule.selectorText.includes(":hover")) continue;
        const style = rule.style;
        if (!(style.background || style.backgroundColor || style.boxShadow)) continue;
        for (const part of rule.selectorText.split(/,(?![^(]*\))/)) {
          const plain = part.replace(/:hover/g, "").replace(/:not\(\)/g, "").trim();
          if (plain) hoverSelectors.push(plain);
        }
      } else if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) {
        readRules((rule as CSSGroupingRule).cssRules);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      readRules(sheet.cssRules);
    } catch {
      // A sheet from another origin cannot be read.
    }
  }
  const hoverPaints = (el: Element) =>
    hoverSelectors.some((selector) => {
      try {
        return el.matches(selector);
      } catch {
        return false;
      }
    });
  const SKIP = "svg, canvas, textarea, input, select, .xterm, .cm-editor, .monaco-editor, [data-text-edge-skip]";
  const scrolls = (style: CSSStyleDeclaration) =>
    /(auto|scroll)/.test(style.overflowX) || /(auto|scroll)/.test(style.overflowY);
  const clipsX = (style: CSSStyleDeclaration) => style.overflowX !== "visible";
  const clipsY = (style: CSSStyleDeclaration) => style.overflowY !== "visible";

  interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }
  const inner = (el: Element, style: CSSStyleDeclaration): Box => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left + num(style.borderLeftWidth),
      top: r.top + num(style.borderTopWidth),
      right: r.right - num(style.borderRightWidth),
      bottom: r.bottom - num(style.borderBottomWidth),
    };
  };
  const positioned = (el: Element) => getComputedStyle(el).position !== "static";
  // A ::before or ::after placed over its element and painting: the lanes'
  // shared surface and the active row's tint are drawn this way.
  const pseudoSurface = (el: Element, text: Box): Box | null => {
    for (const which of ["::before", "::after"] as const) {
      const style = getComputedStyle(el, which);
      if (!style.content || style.content === "none" || style.content === "normal") continue;
      if (style.display === "none" || style.visibility !== "visible" || num(style.opacity) === 0) continue;
      if (!(style.position === "absolute" || style.position === "fixed") || !paints(style)) continue;
      let block: Element | null = el;
      while (block && block !== document.documentElement && !positioned(block)) block = block.parentElement;
      if (!block) continue;
      const blockStyle = getComputedStyle(block);
      const pad = inner(block, blockStyle);
      const box = {
        left: pad.left + num(style.left),
        top: pad.top + num(style.top),
        right: pad.right - num(style.right),
        bottom: pad.bottom - num(style.bottom),
      };
      const midX = (text.left + text.right) / 2;
      const midY = (text.top + text.bottom) / 2;
      if (box.right - box.left < text.right - text.left) continue;
      if (midX < box.left || midX > box.right || midY < box.top || midY > box.bottom) continue;
      return {
        left: box.left + num(style.borderLeftWidth),
        top: box.top + num(style.borderTopWidth),
        right: box.right - num(style.borderRightWidth),
        bottom: box.bottom - num(style.borderBottomWidth),
      };
    }
    return null;
  };
  const describe = (el: Element) => {
    const id = el.getAttribute("data-testid");
    if (id) return `[data-testid="${id}"]`;
    const role = el.getAttribute("role");
    const classes = Array.from(el.classList).filter((name) => !/^(is-|has-)/.test(name)).slice(0, 2);
    const tag = el.tagName.toLowerCase();
    if (classes.length) return `${tag}.${classes.join(".")}`;
    return role ? `${tag}[role="${role}"]` : tag;
  };
  const areaOf = (el: Element) => {
    for (const area of args.areas) if (el.closest(area.selector)) return area.name;
    // The title bar and the status bar carry no name of their own.
    const r = el.getBoundingClientRect();
    if (r.bottom <= 40) return "Title bar";
    if (r.top >= innerHeight - 30) return "Status bar";
    return "other";
  };
  const visible = (el: Element) => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || num(style.opacity) === 0) return false;
      if (node === el && style.visibility !== "visible") return false;
    }
    return true;
  };

  // The part of `start` that shows through every clipping ancestor up to
  // `scope`, whether one of them cuts it without an ellipsis, or null when
  // none of it shows.
  const clipBox = (from: Element, start: Box, lines: number, scope: Element): { box: Box; cut: boolean } | null => {
    let box = start;
    let cut = false;
    let scrolledY = false;
    for (let el: Element | null = from; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (clipsX(style) || clipsY(style)) {
        const pad = inner(el, style);
        if (clipsX(style)) {
          if (box.right <= pad.left || box.left >= pad.right) return null;
          if (box.left < pad.left - 0.5 || box.right > pad.right + 0.5) {
            if (/(auto|scroll)/.test(style.overflowX)) return null;
            if (style.textOverflow === "ellipsis") {
              box = { ...box, left: Math.max(box.left, pad.left), right: Math.min(box.right, pad.right - num(style.paddingRight)) };
            } else {
              cut = true;
              box = { ...box, left: Math.max(box.left, pad.left), right: Math.min(box.right, pad.right) };
            }
          }
        }
        if (/(auto|scroll)/.test(style.overflowY)) scrolledY = true;
        else if (clipsY(style) && !scrolledY) {
          if (box.bottom <= pad.top || box.top >= pad.bottom) return null;
          const over = box.top < pad.top - 1.5 || box.bottom > pad.bottom + 1.5;
          const clamped = style.getPropertyValue("-webkit-line-clamp") !== "none" && lines > 1;
          if (over && !clamped) cut = true;
        }
      }
      if (el === scope) break;
    }
    return { box, cut };
  };

  // The nearest surface around a box of text, starting at `from`.
  const findSurface = (from: Element, box: Box): { surface: Element; edge: Box; compact: boolean } | null => {
    for (let el: Element | null = from; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      const own = paints(style) || scrolls(style) || (style.display !== "inline" && hoverPaints(el));
      const pseudo = pseudoSurface(el, box);
      if (own || pseudo) {
        const mine = inner(el, style);
        const edge =
          own && pseudo
            ? {
                left: Math.max(mine.left, pseudo.left),
                top: Math.max(mine.top, pseudo.top),
                right: Math.min(mine.right, pseudo.right),
                bottom: Math.min(mine.bottom, pseudo.bottom),
              }
            : (pseudo ?? mine);
        const r = el.getBoundingClientRect();
        const around = el.parentElement?.getBoundingClientRect().width ?? r.width;
        // A chip, badge, key cap or small button: one line high, and either
        // much narrower than what holds it or a pill.
        const pill = num(style.borderTopLeftRadius) >= r.height / 2 - 1;
        const compact = el.tagName === "KBD" || r.height <= 20 || (r.height <= 30 && (pill || r.width <= 0.6 * around || r.width <= 96));
        return { surface: el, edge, compact };
      }
      if (el === document.body) break;
    }
    return null;
  };

  const check = (parent: Element, content: string, box: Box, lines: number, cut: boolean) => {
    const found = findSurface(parent, box);
    if (!found) return;
    const { surface, edge, compact } = found;
    const min = compact ? args.chipMin : args.rowMin;
    const report = (side: Side, gap: number, need: number) =>
      out.push({
        area: areaOf(parent),
        surface: describe(surface),
        selector: describe(parent),
        text: content.slice(0, 40),
        side,
        gap: Math.round(gap * 10) / 10,
        min: need,
      });
    if (cut) report("cut", 0, 0);
    const left = box.left - edge.left;
    const right = edge.right - box.right;
    if (left < min - 0.5 || args.all) report("left", left, min);
    if (right < min - 0.5 || args.all) report("right", right, min);
    if (compact && lines === 1) {
      const top = box.top - edge.top;
      const bottom = edge.bottom - box.bottom;
      if (top < args.chipVMin - 0.5 || args.all) report("top", top, args.chipVMin);
      if (bottom < args.chipVMin - 0.5 || args.all) report("bottom", bottom, args.chipVMin);
    }
  };

  const scopes = Array.from(document.querySelectorAll(args.scope));
  const seen = new Set<Node>();
  const ruler = document.createElement("canvas").getContext("2d");
  for (const scope of scopes) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (seen.has(node)) continue;
      seen.add(node);
      const content = node.data.replace(/\s+/g, " ").trim();
      if (!content) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP) || !visible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
      if (!rects.length) continue;
      const box: Box = {
        left: Math.min(...rects.map((r) => r.left)),
        top: Math.min(...rects.map((r) => r.top)),
        right: Math.max(...rects.map((r) => r.right)),
        bottom: Math.max(...rects.map((r) => r.bottom)),
      };
      const lines = new Set(rects.map((r) => Math.round(r.top))).size;
      if (box.right < 0 || box.left > innerWidth) continue;
      // Clip it by every ancestor that clips, up to the scope. A list
      // scrolled out of view keeps its layout, so text above or below the
      // fold of a vertical scroller is measured as if scrolled to.
      const clipped = clipBox(parent, box, lines, scope);
      if (!clipped || clipped.box.right - clipped.box.left < 1) continue;
      check(parent, content, clipped.box, lines, clipped.cut);
    }

    // A field's placeholder is text too: measured from the field's font, cut
    // when it does not fit its line (or lines) or runs under a control laid
    // over the field.
    for (const field of Array.from(scope.querySelectorAll("input, textarea")) as Array<HTMLInputElement | HTMLTextAreaElement>) {
      if (seen.has(field) || !field.placeholder || field.value || !ruler || !visible(field)) continue;
      if (field.closest(".xterm, .cm-editor, .monaco-editor, [data-text-edge-skip]")) continue;
      seen.add(field);
      if (field instanceof HTMLInputElement && !["text", "search", "url", "email", ""].includes(field.type)) continue;
      const style = getComputedStyle(field);
      const hint = getComputedStyle(field, "::placeholder");
      // A placeholder drawn in clear ink is shown by a copy laid over the field.
      if (/^transparent$|rgba\(.*,\s*0\)$/.test(hint.color)) continue;
      const frame = inner(field, style);
      const content = {
        left: frame.left + num(style.paddingLeft),
        top: frame.top + num(style.paddingTop),
        right: frame.right - num(style.paddingRight),
        bottom: frame.bottom - num(style.paddingBottom),
      };
      const room = content.right - content.left;
      if (room < 4 || content.bottom - content.top < 4) continue;
      ruler.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const width = ruler.measureText(field.placeholder).width;
      const lineHeight = num(style.lineHeight) || num(style.fontSize) * 1.2;
      // An input, or a textarea kept to one line, shows a placeholder too
      // long for it with an ellipsis or cuts it.
      const oneLine = field instanceof HTMLInputElement || /^(nowrap|pre)$/.test(style.whiteSpace);
      // An input's placeholder takes the field's text-overflow; a textarea's
      // shows an ellipsis only when its ::placeholder clips too.
      const ellipsis =
        field instanceof HTMLInputElement
          ? [style.textOverflow, hint.textOverflow].includes("ellipsis")
          : hint.textOverflow === "ellipsis" && hint.overflowX !== "visible";
      const fits = oneLine ? 1 : Math.max(1, Math.floor((content.bottom - content.top + 1) / lineHeight));
      const needs = oneLine ? (width > room + 0.5 ? 2 : 1) : Math.ceil(width / room);
      let cut = needs > fits && !(oneLine && ellipsis);
      const end = content.left + Math.min(width, room);
      const middle = content.top + Math.min(lineHeight, content.bottom - content.top) / 2;
      const atEnd = document.elementFromPoint(end - 1, middle);
      if (atEnd && atEnd !== field && !field.contains(atEnd)) cut = true;
      const box = { left: content.left, top: middle - lineHeight / 2, right: end, bottom: middle + lineHeight / 2 };
      check(field, `placeholder: ${field.placeholder}`, box, 1, cut);
    }
  }
  return out;
}

export async function measure(page: Page, scope: string, areas: Area[]): Promise<Offender[]> {
  // Text measured in a fallback font while Inter is still loading would be
  // wider or narrower than what the user sees.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page.evaluate(measureInPage, { scope, areas, rowMin: ROW_MIN, chipMin: CHIP_MIN, chipVMin: CHIP_V_MIN, all: process.env.TEXT_EDGE_ALL === "1" });
}

export function offenderKey(item: Offender): string {
  return `${item.area} | ${item.surface} | ${item.selector} | ${item.text} | ${item.side}`;
}

export function table(rows: Array<Offender & { where?: string }>): string {
  const head = ["area", "surface", "selector", "text", "gap", "min", "side", "where"];
  const body = rows.map((row) => [row.area, row.surface, row.selector, JSON.stringify(row.text), String(row.gap), String(row.min), row.side, row.where ?? ""]);
  const widths = head.map((title, index) => Math.min(48, Math.max(title.length, ...body.map((cells) => cells[index].length))));
  const line = (cells: string[]) => cells.map((cell, index) => cell.slice(0, widths[index]).padEnd(widths[index])).join("  ");
  return [line(head), ...body.map(line)].join("\n");
}
