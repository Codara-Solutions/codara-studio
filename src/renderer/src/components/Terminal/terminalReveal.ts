import type { Terminal } from "@xterm/xterm";

// Scrolls a pane's terminal to a line the Catch-up panel names and flashes it
// (DESIGN.md, "Catch-up panel"): pressing a prompt, an answer or an ask there
// shows where it was said. The panel sends the words; each terminal looks
// for them in its own scrollback, newest first, so nothing has to be marked
// while the agent writes. A place scrolled out of the scrollback is not found.
// An agent that draws its own full screen (Claude Code since 2.1) leaves no
// scrollback at all: only what is on its screen can be lit there.

export const TERMINAL_REVEAL_EVENT = "codara:terminal-reveal";
export const TERMINAL_REVEAL_FLASH_MS = 1_400;

/** "off-screen": not found on a full-screen app's screen, which keeps the rest inside itself. */
export type TerminalRevealResult = "shown" | "gone" | "off-screen";

export interface TerminalRevealDetail {
  paneId: string;
  /** What to look for, best first: the first that is found is shown. */
  needles: string[];
  /** Called at once by the pane's terminal. */
  reply: (result: TerminalRevealResult) => void;
}

export interface TerminalRow {
  text: string;
  /** A soft wrap of the row above: one line with it. */
  wrapped: boolean;
}

const HEAD_CHARS = 40;
const SHORT_HEAD_CHARS = 8;

// What an agent's TUI draws around words: box lines and blocks, its bullets
// ("●", "⎿", "❯", "✻") and the status line's marks.
const TUI_MARKS_RE = /[─-▟●○◆◇⎿❯›•✻✶✳⏵⏺▶▸]/g;
// A shell's or an agent's prompt drawn before his words: "> yes", "$ yes".
const PROMPT_MARK_RE = /^[>$] ?/;

/** Words as compared: no Markdown marks or TUI marks, one space, lower case. */
function plain(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(TUI_MARKS_RE, " ")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The needle's start, cut at a word: a long sentence wraps in the terminal, its start stays on one line. */
export function revealHead(needle: string): string {
  const text = plain(needle);
  if (text.length <= HEAD_CHARS) return text;
  const cut = text.lastIndexOf(" ", HEAD_CHARS);
  return text.slice(0, cut > 12 ? cut : HEAD_CHARS);
}

/**
 * The buffer row where a needle's start was written last, or null. Soft
 * wrapped rows are read as one line, and a line is read with the next one,
 * since an agent's TUI breaks its own lines with an indent.
 */
export function findRevealRow(rows: readonly TerminalRow[], needles: readonly string[]): { row: number; rows: number } | null {
  const lines: { row: number; rows: number; text: string }[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const last = lines[lines.length - 1];
    if (rows[index].wrapped && last) {
      last.text += rows[index].text;
      last.rows += 1;
    } else {
      lines.push({ row: index, rows: 1, text: rows[index].text });
    }
  }
  const texts = lines.map((line) => plain(line.text));
  for (const needle of needles) {
    const head = revealHead(needle);
    if (head.length < 3) continue;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      // A few words ("yes") also start the agent's own lines ("Yes, all 214 tests are
      // green"): only a line that holds them alone, after its prompt mark.
      if (head.length < SHORT_HEAD_CHARS) {
        if (texts[index].replace(PROMPT_MARK_RE, "") === head) return { row: lines[index].row, rows: lines[index].rows };
        continue;
      }
      const joined = index + 1 < lines.length ? `${texts[index]} ${texts[index + 1]}` : texts[index];
      // Found on this line, not only on the next one.
      if (joined.includes(head) && joined.indexOf(head) < texts[index].length) return { row: lines[index].row, rows: lines[index].rows };
    }
  }
  return null;
}

function bufferRows(term: Terminal): TerminalRow[] {
  const buffer = term.buffer.active;
  const rows: TerminalRow[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    // A soft wrap can fall on a space: kept, or the two halves' words run together.
    const wrapsOn = buffer.getLine(index + 1)?.isWrapped ?? false;
    rows.push({ text: line?.translateToString(!wrapsOn) ?? "", wrapped: line?.isWrapped ?? false });
  }
  return rows;
}

/**
 * Where a found row is shown: the line to scroll to (a few lines above it),
 * and its row on the screen then. A full-screen app's buffer is its screen
 * and does not scroll.
 */
export function revealPlacement(
  buffer: { type: "normal" | "alternate"; baseY: number },
  row: number,
): { scrollTo: number | null; screenRow: number } {
  if (buffer.type === "alternate") return { scrollTo: null, screenRow: row };
  const scrollTo = Math.max(0, Math.min(row - 2, buffer.baseY));
  return { scrollTo, screenRow: row - scrollTo };
}

/** Shows a found row a few lines from the top and flashes it. */
function reveal(term: Terminal, found: { row: number; rows: number }): void {
  const buffer = term.buffer.active;
  const place = revealPlacement(buffer, found.row);
  if (place.scrollTo === null) {
    // xterm hides decorations while the alternate buffer is on: a plain overlay instead.
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) return;
    const height = screen.clientHeight / term.rows;
    const flash = document.createElement("div");
    flash.className = "terminal-reveal-flash";
    flash.style.cssText = `position:absolute;left:0;right:0;z-index:10;top:${place.screenRow * height}px;height:${found.rows * height}px`;
    screen.appendChild(flash);
    window.setTimeout(() => flash.remove(), TERMINAL_REVEAL_FLASH_MS);
    return;
  }
  term.scrollToLine(place.scrollTo);
  const marker = term.registerMarker(found.row - (buffer.baseY + buffer.cursorY));
  if (!marker) return;
  const decoration = term.registerDecoration({ marker, width: term.cols, height: found.rows, layer: "top" });
  decoration?.onRender((element) => element.classList.add("terminal-reveal-flash"));
  window.setTimeout(() => {
    decoration?.dispose();
    marker.dispose();
  }, TERMINAL_REVEAL_FLASH_MS);
}

/**
 * Answers the panel's reveal requests for one pane. A read-only mirror of the
 * pane (the automation board's) stays still and silent: only the pane itself
 * moves, and its answer is the one the panel shows.
 */
export function registerTerminalReveal(term: Terminal, paneId: string, isMirror: () => boolean = () => false): () => void {
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent<TerminalRevealDetail>).detail;
    if (!detail || detail.paneId !== paneId || isMirror()) return;
    const found = findRevealRow(bufferRows(term), detail.needles);
    if (found) reveal(term, found);
    detail.reply(found ? "shown" : term.buffer.active.type === "alternate" ? "off-screen" : "gone");
  };
  window.addEventListener(TERMINAL_REVEAL_EVENT, onReveal);
  return () => window.removeEventListener(TERMINAL_REVEAL_EVENT, onReveal);
}
