import { claudeComposerBox, codexComposerBox, contentReading, rowText, type ScreenRow } from "./agent-composer-screen";
import { CodexTerminalScreen } from "./codex-terminal-screen";
import * as pty from "./pty-manager";
import { codexRewindScreen } from "./terminal-agent-notify";

// What Chat needs from a CLI's own screen before it types into it: whether a
// native menu would swallow the keys, and what the input box holds.

export type ScreenRuntime = "claude" | "codex" | "pi";

export interface PaneScreen {
  screen: CodexTerminalScreen;
  dispose(): void;
}

/** Codex keeps a screen for the notifier. The others replay the pane's tail. */
export function openPaneScreen(paneId: string, runtime: ScreenRuntime): PaneScreen | null {
  if (runtime === "codex") {
    const screen = codexRewindScreen(paneId);
    return screen && { screen, dispose() {} };
  }
  const size = pty.sessionDimensions(paneId);
  if (!size) return null;
  const screen = new CodexTerminalScreen(size.cols, size.rows);
  for (const chunk of pty.readTailChunks(paneId, 4 * 1024 * 1024) ?? []) screen.write(chunk);
  const untap = pty.tap(paneId, chunk => {
    // A CLI redraws for its new size, so the next output is laid out for it.
    const now = pty.sessionDimensions(paneId);
    if (now) screen.resize(now.cols, now.rows);
    screen.write(chunk);
  });
  return { screen, dispose() { untap(); screen.dispose(); } };
}

/** Claude Code and Codex also run outside the alternate screen, with blank rows below them. */
export function paneFrame(paneId: string, runtime: ScreenRuntime, screen: CodexTerminalScreen) {
  const size = pty.sessionDimensions(paneId);
  if (!size || !screen.matchesSize(size.cols, size.rows)) return null;
  const view = runtime === "pi" ? screen.alternateFrame() : screen.frame();
  if (!view || runtime === "pi") return view;
  let end = view.rows.length;
  while (end > view.cursorY + 1 && !rowText(view.rows[end - 1]).trim()) end--;
  return { ...view, rows: view.rows.slice(0, end) };
}

function composerRows(rows: readonly ScreenRow[], runtime: "claude" | "codex", cols: number): ScreenRow[] | null {
  const box = runtime === "claude" ? claudeComposerBox(rows, cols) : codexComposerBox(rows, cols);
  if (box) return rows.slice(box.first, box.last + 1);
  if (runtime === "claude") return null;
  // Codex draws neither rules nor shading until the terminal reports its
  // background. The prompt then runs from its glyph to the padding row.
  let first = rows.length - 1;
  while (first >= 0 && rows[first][0]?.ch !== "›") first--;
  if (first < 0) return null;
  const end = rows.findIndex((row, i) => i > first && !rowText(row).trim());
  return end < 0 ? null : rows.slice(first, end);
}

/**
 * The input box without its glyph, placeholder and whitespace. Whitespace is
 * dropped because a chip can wrap across two rows. Null when no box is drawn,
 * which includes every native menu.
 */
export function composerContent(paneId: string, runtime: "claude" | "codex", screen: CodexTerminalScreen): string | null {
  const view = paneFrame(paneId, runtime, screen);
  if (!view || menuFooter(view.rows)) return null;
  const rows = composerRows(view.rows, runtime, view.cols);
  if (!rows) return null;
  const cells = rows.map(row => row.filter(cell => cell.ch !== "│"));
  cells[0] = cells[0].slice(cells[0].findIndex(cell => cell.ch.trim()) + 1);
  const drawn = cells.flat().filter(cell => !/^[\u2800-\u28ff]$/.test(cell.ch));
  // Claude Code's caret sits on the placeholder's first letter, which is then not dim.
  if (contentReading(drawn) === "empty") return "";
  // Placeholders and suggestions are dim. Text the user typed never is.
  return drawn.filter(cell => !cell.dim)
    .map(cell => cell.ch).join("").replace(/\s+/g, "");
}

function menuFooter(rows: readonly ScreenRow[]): boolean {
  let last = rows.length - 1;
  while (last >= 0 && !rowText(rows[last]).trim()) last--;
  return last >= 0 && /\besc(?:ape)?(?: to)? (?:cancel|back|close|exit|dismiss)\b/i.test(rowText(rows[last]));
}

/** A native picker, dialog or panel that Esc leaves. Never a guess from a missing prompt. */
export function nativeMenuOpen(paneId: string, runtime: ScreenRuntime, screen: CodexTerminalScreen): boolean {
  const view = paneFrame(paneId, runtime, screen);
  return !!view && menuFooter(view.rows);
}

/** Resolves with the first value `read` returns, or null at the deadline or when the screen closes. */
export function waitForScreen<T>(screen: CodexTerminalScreen, timeout: number, read: () => T | null): Promise<T | null> {
  return new Promise(resolve => {
    const finish = (value: T | null) => {
      unsubscribe();
      clearTimeout(timer);
      resolve(value);
    };
    const check = (closed = false) => {
      const value = closed ? null : read();
      if (closed || value !== null) finish(value);
    };
    const timer = setTimeout(() => finish(null), timeout);
    const unsubscribe = screen.onFrame(check);
    check();
  });
}
