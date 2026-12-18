import type { Terminal } from "@xterm/xterm";

// Catch-up can read xterm's scrollback or the visible screen of a full-screen
// program. The rest of that program's history belongs to it. Sending wheel
// reports to look through it would move its view or change a pending choice.
export const TERMINAL_REVEAL_EVENT = "codara:terminal-reveal";
export const TERMINAL_REVEAL_FLASH_MS = 1_400;

export type TerminalRevealResult = "shown" | "gone" | "off-screen";

export interface TerminalRevealDetail {
  paneId: string;
  /** In display order. A later excerpt can disambiguate a repeated opening. */
  needles: string[];
  /** Answered synchronously by the pane that owns the view. */
  reply: (result: TerminalRevealResult) => void;
}

export interface TerminalRow {
  text: string;
  /** A soft wrap of the row above: one line with it. */
  wrapped: boolean;
}

const WORD = /[\p{L}\p{N}_]/u;
const SHORT_TEXT = 8;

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
    .replace(/__|[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Match a complete excerpt at one location. A shared opening, a fragment of
 * another identifier or the same answer twice cannot identify a turn.
 * TUIs hard-wrap with spaces. Separate Chat messages never form one line.
 */
export function findRevealRow(
  rows: readonly TerminalRow[],
  needles: readonly string[],
  source: "terminal" | "chat" = "terminal",
): { row: number; rows: number } | null {
  const lines: { row: number; rows: number; text: string }[] = [];
  for (const [row, line] of rows.entries()) {
    const last = lines.at(-1);
    if (line.wrapped && last) {
      last.text += line.text;
      last.rows += 1;
    } else {
      lines.push({ row, rows: 1, text: line.text });
    }
  }
  const texts = lines.map((line) => plain(line.text));
  const content = texts.join(source === "chat" ? "\n" : " ");
  for (const needle of needles) {
    const words = plain(needle);
    if (words.length < 3) continue;
    let match = -1;
    let index = 0;
    let start = 0;
    for (let at = content.indexOf(words); at !== -1; at = content.indexOf(words, at + 1)) {
      if (WORD.test(words[0]) && WORD.test(content[at - 1] ?? "")) continue;
      if (WORD.test(words[words.length - 1]) && WORD.test(content[at + words.length] ?? "")) continue;
      while (start + texts[index].length <= at) {
        start += texts[index].length + 1;
        index += 1;
      }
      if (words.length < SHORT_TEXT && texts[index].replace(PROMPT_MARK_RE, "") !== words) continue;
      if (match !== -1 && match !== index) {
        match = -1;
        break;
      }
      match = index;
    }
    if (match !== -1) return { row: lines[match].row, rows: lines[match].rows };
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

function reveal(term: Terminal, found: { row: number; rows: number }, beforeScroll?: () => void): (() => void) | undefined {
  const buffer = term.buffer.active;
  const place = revealPlacement(buffer, found.row);
  if (place.scrollTo === null) {
    // xterm hides decorations while the alternate buffer is on.
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) return;
    const height = screen.clientHeight / term.rows;
    const flash = document.createElement("div");
    flash.className = "terminal-reveal-flash";
    flash.style.cssText = `position:absolute;left:0;right:0;z-index:10;top:${place.screenRow * height}px;height:${found.rows * height}px`;
    screen.appendChild(flash);
    return () => flash.remove();
  }
  if (found.row < buffer.viewportY || found.row >= buffer.viewportY + term.rows) {
    // The viewport's bottom-follow recovery otherwise undoes the jump on the next write.
    beforeScroll?.();
    term.scrollToLine(place.scrollTo);
  }
  const marker = term.registerMarker(found.row - (buffer.baseY + buffer.cursorY));
  if (!marker) return;
  const decoration = term.registerDecoration({ marker, width: term.cols, height: found.rows, layer: "top" });
  decoration?.onRender((element) => element.classList.add("terminal-reveal-flash"));
  return () => {
    decoration?.dispose();
    marker.dispose();
  };
}

export function registerTerminalReveal(
  term: Terminal,
  paneId: string,
  isMirror: () => boolean = () => false,
  beforeScroll?: () => void,
): () => void {
  let clearFlash: (() => void) | undefined;
  let timer: number | undefined;
  const clear = () => {
    window.clearTimeout(timer);
    clearFlash?.();
    clearFlash = undefined;
  };
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent<TerminalRevealDetail>).detail;
    if (!detail || detail.paneId !== paneId || isMirror()) return;
    clear();
    const found = findRevealRow(bufferRows(term), detail.needles);
    if (!found) {
      detail.reply(term.buffer.active.type === "alternate" ? "off-screen" : "gone");
      return;
    }
    clearFlash = reveal(term, found, beforeScroll);
    if (clearFlash) timer = window.setTimeout(clear, TERMINAL_REVEAL_FLASH_MS);
    detail.reply("shown");
  };
  window.addEventListener(TERMINAL_REVEAL_EVENT, onReveal);
  return () => {
    clear();
    window.removeEventListener(TERMINAL_REVEAL_EVENT, onReveal);
  };
}
