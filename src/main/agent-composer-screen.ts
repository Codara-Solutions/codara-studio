import { Terminal } from "@xterm/headless";
import { CODEX_LIVE_IDENTITY, codexComposerSparkle } from "@shared/agent-patterns";
import { applyUnicode11Widths } from "@shared/terminal-unicode";

// What an agent's input box shows on its screen, read from terminal cells for
// Chat and hibernation. Keys alone cannot tell an empty box
// from a draft (Backspace, Esc, a recalled prompt, a removed paste), so the
// screen is asked once keys say a draft may be there.
//
// Only a layout recognized in full counts. Anything else reads as null and
// the key belief stands, keeping the pane awake or blocking a Chat send:
// - Claude Code: a full-width rule, one row starting with its prompt glyph,
//   a full-width rule, and its lowest footer at most a few rows below, with
//   no rule or glyph row under it. Draft rows are indented under the glyph,
//   so text a user typed can never pass for the rules around the box.
// - Codex: the last row starting with "›" at the left edge, then at most
//   one blank row down to its lowest footer (CODEX_LIVE_IDENTITY or "? for
//   shortcuts"), with no "›" row under that footer.
// For these two CLIs a box that shows nothing but dim text is empty: they draw their
// placeholder and suggestions dim (Claude Code inverts the placeholder's
// first letter as its caret), and never draw typed text dim. Any other
// color, a pasted-text marker or a second row with text reads as text. An
// empty-looking box of several rows (a draft that may have scrolled) is null.

export type ComposerReading = "empty" | "text";
export type ComposerRuntime = "claude" | "codex" | "pi";

export interface ScreenCell {
  ch: string;
  dim: boolean;
  inverse: boolean;
  foreground: number;
  background: number;
}
export type ScreenRow = ScreenCell[];

// Claude Code's footer under its input box (agent-patterns.ts's UI anchors
// without the launch banner): only drawn while the prompt is up.
export const CLAUDE_PROMPT_FOOTER_RE =
  /\?\s*for\s*shortcuts|shift\s*\+?\s*tab\s*to\s*cycle|\b(?:manual|auto|plan)\s*mode\s*on\b|\baccept\s*edits\s*on\b|\bbypass\s*permissions\s*on\b/i;

// The footer may also be the one Claude Code draws while its box holds
// text ("esc×2 to clear", Vim mode's "-- INSERT --"): the live box is the
// lowest one, and a draft must not send the reader up to an older frame.
const CLAUDE_BOX_FOOTER_RE = new RegExp(
  `${CLAUDE_PROMPT_FOOTER_RE.source}|\\besc\\s*(?:[×x]\\s*2\\s*)?to\\s*clear\\b|--\\s*(?:INSERT|NORMAL|VISUAL)\\s*--`,
  "i",
);
const CLAUDE_GLYPHS = new Set([">", "❯", "›"]);
// Rows between the box's lower rule and its footer: the mode line, a status
// line, a notice.
const CLAUDE_FOOTER_GAP_ROWS = 4;
const RULE_ROW_RE = /^[╭╰]?─+[╮╯]?\s*$/;

export function rowText(row: ScreenRow): string {
  return row.map((cell) => cell.ch).join("");
}

function blank(cell: ScreenCell): boolean {
  return cell.ch.trim() === "";
}

function sparkle(cell: ScreenCell): boolean {
  return codexComposerSparkle(cell.ch, cell.foreground);
}

// A rule drawn from the left edge across most of the width.
function isRule(row: ScreenRow, cols: number): boolean {
  const text = rowText(row);
  if (!RULE_ROW_RE.test(text)) return false;
  const run = text.replace(/[^─]/g, "").length;
  return run >= Math.max(8, Math.floor(cols * 0.6));
}

export function contentReading(cells: readonly ScreenCell[]): ComposerReading {
  const shown = cells.filter((cell) => !blank(cell));
  if (shown.length === 0) return "empty";
  const rest = shown[0].inverse && !shown[0].dim ? shown.slice(1) : shown;
  return rest.length > 0 && rest.every((cell) => cell.dim) ? "empty" : "text";
}

/**
 * Claude Code's lowest input box, whatever its footer says at the moment
 * ("Pasting…" while an image loads). For reading what a paste put there, not
 * for judging that the prompt is up.
 */
export function claudeComposerBox(rows: readonly ScreenRow[], cols: number): { first: number; last: number } | null {
  let bottom = rows.length - 1;
  while (bottom >= 0 && !isRule(rows[bottom], cols)) bottom -= 1;
  let top = bottom - 1;
  while (top >= 0 && !isRule(rows[top], cols)) top -= 1;
  if (top < 0 || bottom - top < 2) return null;
  const first = rows[top + 1].find((cell) => !blank(cell) && cell.ch !== "│");
  return first && CLAUDE_GLYPHS.has(first.ch) ? { first: top + 1, last: bottom - 1 } : null;
}

function readClaude(rows: readonly ScreenRow[], cols: number): ComposerReading | null {
  let footer = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (CLAUDE_BOX_FOOTER_RE.test(rowText(rows[i]))) {
      footer = i;
      break;
    }
  }
  if (footer < 1) return null;
  // Nothing box-like under the footer: a box drawn lower, whatever its
  // footer says, is the live one and this would be an older frame.
  for (let i = footer + 1; i < rows.length; i += 1) {
    const first = rows[i].find((cell) => !blank(cell));
    if (isRule(rows[i], cols) || (first && CLAUDE_GLYPHS.has(first.ch))) return null;
  }
  let bottom = -1;
  for (let i = footer - 1; i >= Math.max(0, footer - 1 - CLAUDE_FOOTER_GAP_ROWS); i -= 1) {
    if (isRule(rows[i], cols)) {
      bottom = i;
      break;
    }
  }
  if (bottom < 1) return null;
  for (let i = bottom + 1; i < footer; i += 1) {
    const first = rows[i].find((cell) => !blank(cell));
    if (first && CLAUDE_GLYPHS.has(first.ch)) return null;
  }
  let top = -1;
  for (let i = bottom - 1; i >= 0; i -= 1) {
    if (isRule(rows[i], cols)) {
      top = i;
      break;
    }
  }
  if (top < 0 || bottom - top < 2) return null;
  // The older rounded box draws side borders.
  const box = rows.slice(top + 1, bottom).map((row) => row.filter((cell) => cell.ch !== "│"));
  const glyphAt = box[0].findIndex((cell) => !blank(cell));
  if (glyphAt < 0 || !CLAUDE_GLYPHS.has(box[0][glyphAt].ch)) return null;
  const readings = [contentReading(box[0].slice(glyphAt + 1)), ...box.slice(1).map(contentReading)];
  if (readings.includes("text")) return "text";
  return box.length === 1 ? "empty" : null;
}

function isCodexFooter(row: ScreenRow): boolean {
  const text = rowText(row);
  return /\?\s*for\s*shortcuts/i.test(text) || CODEX_LIVE_IDENTITY.some((pattern) => pattern.test(text));
}

// When the terminal reports its background, Codex 0.177 shades the entire
// box instead of drawing rules. Require both full padding rows and a single
// continuous fill, so a blank line in a draft cannot act as the bottom edge.
function shadedCodexBox(rows: readonly ScreenRow[], bottom: number, cols: number) {
  const background = rows[bottom][0]?.background;
  if (background === undefined || background < 0 || rows[bottom + 1][0]?.background === background) return null;
  const padding = (row: ScreenRow) => row.length === cols && row.every(cell => blank(cell) || sparkle(cell));
  if (!padding(rows[bottom])) return null;
  let first = bottom;
  while (first >= 0 && rows[first].length && rows[first].every(cell => cell.background === background)) first--;
  const top = first + 1;
  if (top + 2 > bottom || !padding(rows[top]) || rows[top + 1][0]?.ch !== "›") return null;
  return { first: top + 1, last: bottom - 1 };
}

export function codexComposerBox(rows: readonly ScreenRow[], cols: number): { first: number; last: number } | null {
  for (let bottom = rows.length - 2; bottom >= Math.max(2, rows.length - 4); bottom--) {
    const shaded = shadedCodexBox(rows, bottom, cols);
    if (!shaded && !isRule(rows[bottom], cols)) continue;
    const footer = rows.slice(bottom + 1);
    if (!footer.some(isCodexFooter) || footer.some((row) => row[0]?.ch === "›")) return null;
    if (shaded) return shaded;
    for (let first = bottom - 1; first >= 1; first--) {
      if (rows[first][0]?.ch === "›" && isRule(rows[first - 1], cols)) return { first, last: bottom - 1 };
      if (isRule(rows[first], cols)) break;
    }
    return null;
  }
  return null;
}

function readCodex(rows: readonly ScreenRow[], cols: number): ComposerReading | null {
  const prompt = (row: ScreenRow) => contentReading(row.slice(1).filter(cell => !sparkle(cell)));
  const box = codexComposerBox(rows, cols);
  if (box) {
    if (box.last !== box.first) return "text";
    return prompt(rows[box.first]);
  }
  let footer = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (isCodexFooter(rows[i])) {
      footer = i;
      break;
    }
  }
  if (footer < 1) return null;
  // A composer row under the footer: a box drawn lower, whatever its footer
  // says, is the live one and this would be an older frame.
  for (let i = footer + 1; i < rows.length; i += 1) {
    if (rows[i][0]?.ch === "›") return null;
  }
  let composer = -1;
  for (let i = footer - 1; i >= 0; i -= 1) {
    if (rows[i][0]?.ch === "›") {
      composer = i;
      break;
    }
  }
  if (composer < 0) return null;
  const below = rows
    .slice(composer + 1, footer)
    .map((row) => row.filter((cell) => !sparkle(cell)));
  const readings = [prompt(rows[composer]), ...below.map(contentReading)];
  if (readings.includes("text")) return "text";
  // One padding row over the footer is the empty box; more blank rows may
  // be a draft of blank lines whose text scrolled out of view.
  return below.length <= 1 ? "empty" : null;
}

// Pi marks scrolled borders and draws its caret in reverse video. Only
// accept the lowest box with its own context meter or compact TPS footer.
function readPi(rows: readonly ScreenRow[], cols: number): ComposerReading | null {
  const rule = "─".repeat(cols);
  for (let bottom = rows.length - 2; bottom >= Math.max(2, rows.length - 5); bottom--) {
    if (rowText(rows[bottom]) !== rule) continue;
    if (rowText(rows[bottom - 2]) !== rule) return null;
    const meter = rows.slice(bottom + 1).some((row) => {
      const text = rowText(row);
      return /(?:\d+(?:\.\d+)?%|\?)\/\d+(?:\.\d+)?[kM]?\b/i.test(text) ||
        /\bTPS\b.*\d+(?:\.\d+)?[kM]?\s*\/\s*\d+(?:\.\d+)?[kM]?\b/i.test(text);
    });
    if (!meter) return null;
    const input = rows[bottom - 1];
    if (input.some((cell) => cell.ch !== " ")) return "text";
    return input.length === cols && input[0]?.inverse ? "empty" : null;
  }
  return null;
}

/** What the input box on these screen rows holds; null when the layout is not recognized. */
export function readComposer(rows: readonly ScreenRow[], runtime: ComposerRuntime, cols: number): ComposerReading | null {
  if (rows.length === 0) return null;
  if (runtime === "pi") return readPi(rows, cols);
  return runtime === "claude" ? readClaude(rows, cols) : readCodex(rows, cols);
}

/** The rows on screen now, one entry per visible character (wide ones once). */
export function viewportRows(terminal: Terminal): ScreenRow[] {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  const rows: ScreenRow[] = [];
  for (let y = buffer.baseY; y < buffer.baseY + terminal.rows; y += 1) {
    const line = buffer.getLine(y);
    const row: ScreenRow = [];
    if (line) {
      for (let x = 0; x < line.length; x += 1) {
        if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;
        row.push({ ch: cell.getChars() || " ", dim: cell.isDim() !== 0, inverse: cell.isInverse() !== 0,
          foreground: cell.getFgColor(), background: cell.getBgColor() });
      }
    }
    rows.push(row);
  }
  return rows;
}

/**
 * A pane's screen kept for reading its input box: seeded from the pane's
 * recorded output (the bytes a reloaded view replays), then fed every chunk.
 */
export class AgentComposerScreen {
  private readonly terminal: Terminal;
  private pending = 0;
  private disposed = false;

  constructor(cols: number, rows: number) {
    this.terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    applyUnicode11Widths(this.terminal);
  }

  write(data: string | Uint8Array): void {
    if (this.disposed) return;
    this.pending += 1;
    this.terminal.write(data, () => {
      this.pending -= 1;
    });
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.terminal.resize(cols, rows);
  }

  /** Resolves once every byte written so far is on the screen. */
  settled(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((resolve) => this.terminal.write("", resolve));
  }

  /** Null while bytes are still being parsed or the pane's size moved since the last chunk. */
  read(runtime: ComposerRuntime, cols: number, rows: number): ComposerReading | null {
    if (this.disposed || this.pending > 0) return null;
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) return null;
    return readComposer(viewportRows(this.terminal), runtime, cols);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminal.dispose();
  }
}
