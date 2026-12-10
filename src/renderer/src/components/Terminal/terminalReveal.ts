import type { Terminal } from "@xterm/xterm";

import { captureTerminalScreenModes, type TerminalScreenModes } from "./terminalScreenModes";

// Scrolls a pane's terminal to a line the Catch-up panel names and flashes it
// (DESIGN.md, "Catch-up panel"): pressing a prompt, an answer or an ask there
// shows where it was said. The panel sends the words; each terminal looks
// for them in its own scrollback, newest first, so nothing has to be marked
// while the agent writes. A place scrolled out of the scrollback is not found.
// An agent that draws its own full screen (Claude Code since 2.1) leaves no
// scrollback at all and keeps its transcript inside itself: the press turns
// that agent's own view with the wheel reports his mouse wheel would send,
// reading the screen after each turn, until the words are on it.

export const TERMINAL_REVEAL_EVENT = "codara:terminal-reveal";
export const TERMINAL_REVEAL_FLASH_MS = 1_400;

/** "off-screen": not found on a full-screen app's screen, which keeps the rest inside itself. */
export type TerminalRevealResult = "shown" | "gone" | "off-screen";

export interface TerminalRevealDetail {
  paneId: string;
  /** What to look for, best first: the first that is found is shown. */
  needles: string[];
  /**
   * The agent shows a prompt in its pane (a permission, a choice): its view
   * is not turned, since a wheel there could move the prompt's selection and
   * his next Enter would then pick another answer. Asked before the first
   * step and after each one, so a prompt raised while the view turns stops it.
   */
  still?: () => boolean;
  /**
   * Called once by the pane's terminal: at once, or after it turned a
   * full-screen agent's view. Never when a newer press or his own key or
   * wheel took over first.
   */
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

// A full-screen agent's view is turned at most this often and this long per press.
export const REVEAL_SCROLL_STEPS = 60;
export const REVEAL_SCROLL_MS = 8_000;
// The top rows of Claude Code's view hold the prompt of the section in view
// while it is scrolled up: words found there are not yet where they were said.
const EDGE_ROWS = 2;
// A step that changed no more rows than this did not move the view (a spinner
// or a clock turned).
const STILL_ROWS = 2;
const MAX_NOTCHES = 8;

export type RevealDirection = "up" | "down";

/**
 * What xterm sends the program for one wheel notch over a cell (1-based),
 * under the mouse modes it asked for: an SGR mouse report. Null when the
 * wheel would not reach it as one: xterm then turns the wheel into arrow keys,
 * which walk an agent's prompt history, or sends an X10 report as binary,
 * which the pane never forwards for his own wheel (and whose bytes above 127
 * would arrive as typed keys once written as text).
 */
export function wheelReport(
  modes: Pick<TerminalScreenModes, "mouseTracking" | "mouseEncoding">,
  direction: RevealDirection,
  col: number,
  row: number,
): string | null {
  if (modes.mouseTracking === "none" || modes.mouseTracking === "x10") return null;
  const button = direction === "up" ? 64 : 65;
  return modes.mouseEncoding === "SGR" ? `\x1b[<${button};${col};${row}M` : null;
}

/**
 * How many rows the view moved between two screens, its words going down
 * for "up" and up for "down": 0 when it stayed still, null when it moved
 * further than one screen shows (nothing in common).
 */
export function screenShift(before: readonly string[], after: readonly string[], direction: RevealDirection): number | null {
  const changed: number[] = [];
  for (let index = 0; index < after.length; index += 1) {
    if ((before[index] ?? "") !== after[index] && after[index].trim()) changed.push(index);
  }
  if (changed.length <= STILL_ROWS) return 0;
  let best = 0;
  let shift: number | null = null;
  for (let by = 1; by < after.length; by += 1) {
    let same = 0;
    for (const index of changed) {
      const from = direction === "up" ? index - by : index + by;
      if (from >= 0 && from < before.length && before[from] === after[index]) same += 1;
    }
    if (same > best) {
      best = same;
      shift = by;
    }
  }
  return best >= 2 ? shift : null;
}

/** What the stepping needs from a terminal; a fake one in the tests. */
export interface RevealScroll {
  /** The screen's rows now. */
  rows: () => TerminalRow[];
  /** Sends that many wheel notches; false when nothing could be sent. */
  wheel: (direction: RevealDirection, notches: number) => boolean;
  /** Resolves once the program redrew after a turn, or after a short wait. */
  redrawn: () => Promise<void>;
  /** True once a newer press or his own key or wheel took over. */
  stopped: () => boolean;
  now: () => number;
}

export interface RevealScrollResult {
  found: { row: number; rows: number } | null;
  steps: number;
  stopped: boolean;
}

/**
 * Turns a full-screen agent's view up, a step at a time, until the words are
 * on its screen below its top rows. At the top of the transcript it turns
 * back down, so a line below the view (he had scrolled up) is found too (in
 * the upper half, so a newer place just under it wins), and a line found
 * nowhere leaves the view at the live end. Each step aims at
 * half a screen, from the rows the last one moved, so no line is skipped.
 * Bounded by `limits`.
 */
export async function scrollToReveal(
  scroll: RevealScroll,
  needles: readonly string[],
  limits: { steps: number; ms: number } = { steps: REVEAL_SCROLL_STEPS, ms: REVEAL_SCROLL_MS },
): Promise<RevealScrollResult> {
  const start = scroll.now();
  let rows = scroll.rows();
  const target = Math.max(3, Math.floor((rows.length - 10) / 2));
  let direction: RevealDirection = "up";
  let notches = 1;
  let steps = 0;
  let still = 0;
  while (steps < limits.steps && scroll.now() - start < limits.ms) {
    if (scroll.stopped() || !scroll.wheel(direction, notches)) break;
    steps += 1;
    await scroll.redrawn();
    if (scroll.stopped()) return { found: null, steps, stopped: true };
    const next = scroll.rows();
    const shift = screenShift(
      rows.map((row) => row.text),
      next.map((row) => row.text),
      direction,
    );
    rows = next;
    const found = findRevealRow(rows, needles);
    // Turning down meets the oldest place the words were said first: on until
    // it is in the upper half, so a newer place under it comes into view and wins.
    if (found && found.row >= EDGE_ROWS && (direction === "up" || found.row <= rows.length / 2)) {
      return { found, steps, stopped: false };
    }
    if (shift === 0) {
      // Two still steps in a row: an end of the transcript (one alone can be a dropped notch).
      still += 1;
      if (still < 2) continue;
      if (found) return { found, steps, stopped: false };
      if (direction === "down") break;
      direction = "down";
      still = 0;
      continue;
    }
    still = 0;
    if (shift === null) notches = Math.max(1, Math.floor(notches / 2));
    else notches = Math.min(MAX_NOTCHES, Math.max(1, Math.floor((target * notches) / shift)));
  }
  // Out of steps or time: words only in the top rows are still better lit than not.
  const stopped = scroll.stopped();
  return { found: stopped ? null : findRevealRow(rows, needles), steps, stopped };
}

/** Resolves once xterm parsed what the program wrote after a turn and it went quiet, at most `maxMs` later. */
function redrawnOf(term: Terminal, quietMs = 50, maxMs = 400): () => Promise<void> {
  return () =>
    new Promise((resolve) => {
      let quiet = 0;
      const done = () => {
        written.dispose();
        window.clearTimeout(quiet);
        window.clearTimeout(cap);
        resolve();
      };
      const written = term.onWriteParsed(() => {
        window.clearTimeout(quiet);
        quiet = window.setTimeout(done, quietMs);
      });
      const cap = window.setTimeout(done, maxMs);
    });
}

// What xterm sends on its own that is not his hand on the view: the pointer
// moving over the pane (button 32 to 35), the pane gaining or losing focus,
// which the press itself does when it gives him his keys back, and its
// answers to the program's queries (cursor place, device attributes, modes).
const NOT_HIS_TURN_RE =
  /^(?:\x1b\[<3[2-5];\d+;\d+[Mm]|\x1b\[[IO]|\x1b\[[?>=]?[\d;:]*(?:[cnRt]|\$y)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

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

// The pane's own writes that skip xterm's onData (a paste, Shift+Enter, a
// dropped file): each pane's terminal ends its press when told of them.
const handOf = new WeakMap<Terminal, () => void>();

/** His hand wrote to the pane past xterm: a press turning the view stops. */
export function noteTerminalHand(term: Terminal | null | undefined): void {
  if (term) handOf.get(term)?.();
}

/**
 * Answers the panel's reveal requests for one pane. A read-only mirror of the
 * pane (the automation board's) stays still and silent: only the pane itself
 * moves, and its answer is the one the panel shows. `send` writes to the
 * pane's program (false when it may not now); without it a full-screen
 * agent's view is not turned.
 */
export function registerTerminalReveal(
  term: Terminal,
  paneId: string,
  isMirror: () => boolean = () => false,
  send?: (data: string) => boolean,
): () => void {
  // One press turns the view at a time: a newer press, or his own key or wheel, ends it.
  let press = 0;
  const typed = term.onData((data) => {
    if (!NOT_HIS_TURN_RE.test(data)) press += 1;
  });
  const hand = () => {
    press += 1;
  };
  handOf.set(term, hand);
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent<TerminalRevealDetail>).detail;
    if (!detail || detail.paneId !== paneId || isMirror()) return;
    press += 1;
    const found = findRevealRow(bufferRows(term), detail.needles);
    const alternate = term.buffer.active.type === "alternate";
    const modes = alternate && send ? captureTerminalScreenModes(term) : null;
    const col = Math.max(1, Math.floor(term.cols / 2));
    const row = Math.max(2, Math.floor(term.rows / 3));
    const prompt = () => detail.still?.() === true;
    const canTurn = !prompt() && modes !== null && wheelReport(modes, "up", col, row) !== null;
    if (found && (found.row >= EDGE_ROWS || !canTurn)) {
      reveal(term, found);
      detail.reply("shown");
      return;
    }
    if (!canTurn || !modes || !send) {
      detail.reply(alternate ? "off-screen" : "gone");
      return;
    }
    const mine = press;
    const stopped = () => press !== mine || term.buffer.active.type !== "alternate" || prompt();
    void scrollToReveal(
      {
        rows: () => bufferRows(term),
        wheel: (direction, notches) => {
          // Read again each step: a program started inside the agent may read the mouse otherwise.
          const report = wheelReport(captureTerminalScreenModes(term), direction, col, row);
          return report !== null && send(report.repeat(notches));
        },
        redrawn: redrawnOf(term),
        stopped,
        now: () => performance.now(),
      },
      detail.needles,
    ).then((result) => {
      if (result.stopped || stopped()) return;
      if (result.found) reveal(term, result.found);
      detail.reply(result.found ? "shown" : "off-screen");
    });
  };
  window.addEventListener(TERMINAL_REVEAL_EVENT, onReveal);
  return () => {
    press += 1;
    typed.dispose();
    if (handOf.get(term) === hand) handOf.delete(term);
    window.removeEventListener(TERMINAL_REVEAL_EVENT, onReveal);
  };
}
