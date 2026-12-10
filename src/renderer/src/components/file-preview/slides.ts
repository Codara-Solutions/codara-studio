// The parts of a slides tab that hold no React: how big a slide is drawn and
// the deck's text as Copy text gives it.

/** The deck's slides as pptx-preview drew them, in order. */
export const SLIDE_SELECTOR = ".pptx-preview-slide-wrapper";

/**
 * The scale a slide of `slide` CSS px is drawn at in a pane of `pane` px,
 * less `pad` px on each side. Whole: the whole slide fits; otherwise only its
 * width does (the deck scrolls).
 */
export function slideFit(
  pane: { width: number; height: number },
  slide: { width: number; height: number },
  pad: { x: number; y: number },
  whole: boolean,
): number {
  if (pane.width <= 0 || slide.width <= 0) return 1;
  const width = (pane.width - pad.x * 2) / slide.width;
  if (!whole || pane.height <= 0 || slide.height <= 0) return Math.max(0.05, width);
  return Math.max(0.05, Math.min(width, (pane.height - pad.y * 2) / slide.height));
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
