// The parts of a slides tab that hold no React: how big a slide is drawn,
// which key moves where in the strip and while presenting, and the deck's
// text as Copy text gives it.

export type SlideMove = "next" | "previous" | "first" | "last";

/** The deck's slides as pptx-preview drew them, in order. */
export const SLIDE_SELECTOR = ".pptx-preview-slide-wrapper";

/**
 * The 1-based slide a node is drawn on, from its slide's numbered class
 * (`pptx-preview-slide-wrapper-0` is slide 1); null outside a slide.
 */
export function slideOf(node: Node): number | null {
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const slide = el?.closest(SLIDE_SELECTOR);
  const number = slide && /(?:^|\s)pptx-preview-slide-wrapper-(\d+)(?:\s|$)/.exec(slide.className);
  return number ? Number(number[1]) + 1 : null;
}

/**
 * How a slide of `slide` CSS px is drawn in a pane of `pane` px, less `pad`
 * px on each side. `scale` fits its width: the zoom's 100%, the deck
 * scrolls. `whole` is the zoom, as a share of that, that fits the whole
 * slide (Whole slide, the zoom's Whole page), never wider than the width;
 * none until the pane is measured.
 */
export function slideFit(
  pane: { width: number; height: number },
  slide: { width: number; height: number },
  pad: { x: number; y: number },
): { scale: number; whole?: number } {
  if (pane.width <= 0 || slide.width <= 0) return { scale: 1 };
  const scale = Math.max(0.05, (pane.width - pad.x * 2) / slide.width);
  if (pane.height <= 0 || slide.height <= 0) return { scale };
  return { scale, whole: Math.max(0.05, Math.min(1, (pane.height - pad.y * 2) / slide.height / scale)) };
}

/** A key in the slide strip: the arrows walk it, Home and End jump to its ends. */
export function stripMove(key: string): SlideMove | null {
  if (key === "ArrowDown" || key === "ArrowRight" || key === "PageDown") return "next";
  if (key === "ArrowUp" || key === "ArrowLeft" || key === "PageUp") return "previous";
  if (key === "Home") return "first";
  if (key === "End") return "last";
  return null;
}

/** A key while presenting: Space, Enter and N go on too, Backspace and P go back. */
export function showMove(key: string): SlideMove | null {
  if (key === " " || key === "Enter" || key === "n" || key === "N") return "next";
  if (key === "Backspace" || key === "p" || key === "P") return "previous";
  return stripMove(key);
}

/** Where a move lands, 1-based, inside a deck of `count`. */
export function moveSlide(current: number, move: SlideMove, count: number): number {
  if (count < 1) return 0;
  const target =
    move === "next" ? current + 1 : move === "previous" ? current - 1 : move === "first" ? 1 : count;
  return Math.min(count, Math.max(1, target));
}

/**
 * All slides' text, slide by slide: a "Slide N" line, then that slide's
 * paragraphs, a blank line between slides. A slide without text keeps its
 * line, so the numbers match the deck.
 */
export function deckText(slides: string[][]): string {
  return slides
    .map((lines, index) => [`Slide ${index + 1}`, ...lines.map((line) => line.trim()).filter(Boolean)].join("\n"))
    .join("\n\n");
}

/**
 * A still copy of a drawn slide, for the strip and the show. It loses the
 * deck's class (the page field and the strip's own rule count those) and the
 * chart marker (a copied chart is a picture, nothing to recover).
 */
export function copySlide(slide: Element): HTMLElement {
  const copy = slide.cloneNode(true) as HTMLElement;
  copy.removeAttribute("class");
  copy.style.margin = "0";
  copy.querySelectorAll("[_echarts_instance_]").forEach((el) => el.removeAttribute("_echarts_instance_"));
  return copy;
}

function textOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeName === "BR") return "\n";
  let out = "";
  node.childNodes.forEach((child) => {
    out += textOf(child);
  });
  return out;
}

/**
 * One drawn slide's text, in the order it was drawn: each paragraph a line,
 * a table one line per row with its cells between " | ". Chart labels are
 * pictures of data, not the slide's words, and are left out.
 */
export function slideLines(slide: Element): string[] {
  const lines: string[] = [];
  slide.querySelectorAll("p, table").forEach((el) => {
    if (el.closest("svg")) return;
    if (el.nodeName === "TABLE") {
      el.querySelectorAll("tr").forEach((row) => {
        const cells = Array.from(row.querySelectorAll("td, th"), (cell) => textOf(cell).replace(/\s+/g, " ").trim());
        if (cells.some(Boolean)) lines.push(cells.join(" | "));
      });
      return;
    }
    if (el.closest("table")) return;
    for (const line of textOf(el).split("\n")) if (line.trim()) lines.push(line.trim());
  });
  return lines;
}
