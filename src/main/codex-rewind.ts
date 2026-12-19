import type { CodexTerminalScreen } from "./codex-terminal-screen";
import { codexComposerBox, readComposer } from "./agent-composer-screen";

const REVERTED = "• Conversation reverted to this point. File changes are unchanged.";
type RewindFrame = "empty" | "selected" | "reverted" | "other";
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

// The picker's Enter can affect the real conversation. Only the newest
// visible prompt, highlighted by Codex itself, can confirm Chat's target.
export function rewindFrame(screen: CodexTerminalScreen, prompt: string): RewindFrame | null {
  const view = screen.idleAlternateFrame();
  if (!view) return null;
  const { rows, cols, cursorX, cursorY } = view;
  const box = codexComposerBox(rows, cols);
  if (!box) return null;
  const lines = rows.map((row) => row.map((cell) => cell.ch).join("").trimEnd());
  if (screen.inRewindPicker()) {
    if (!rows[box.first][0].dim || readComposer(rows, "codex", cols) !== "empty") return "other";
    const history = rows.slice(0, box.first - 1);
    let start = history.length - 1;
    while (start >= 0 && history[start][0].ch !== "›") start--;
    if (start < 0 || !history[start][0].dim) return "other";
    const selected = history.slice(start).map((row) => row.filter((cell) => cell.inverse).map((cell) => cell.ch).join(""));
    return selected[0].trim() && flat(selected.join(" ")) === flat(prompt) ? "selected" : "other";
  }
  if (cursorY !== box.last || rows[box.first][0].dim ||
      lines.some((line) => line.trim() === "Resuming session…")) return null;
  if (readComposer(rows, "codex", cols) === "empty" && cursorX === 2) return "empty";
  const draft = lines.slice(box.first, box.last + 1).map((line) => line.slice(2));
  const history = flat(lines.slice(0, box.first - 1).join(" "));
  if (flat(draft.join(" ")) === flat(prompt) &&
      history.endsWith(REVERTED)) return "reverted";
  return "other";
}

export function waitForRewindFrame(screen: CodexTerminalScreen, prompt: string, expected: RewindFrame, timeout: number): Promise<boolean> {
  return waitForFrame(screen, timeout, () => {
    const frame = rewindFrame(screen, prompt);
    if (frame === expected) return true;
    return frame === "other" && expected !== "empty" ? false : null;
  });
}

// Native selection can be any earlier prompt or image. This observation
// authorizes a history refresh only. It never authorizes a keystroke.
export function waitForTerminalRevert(screen: CodexTerminalScreen): Promise<boolean> {
  return waitForFrame(screen, 30_000, () => {
    if (screen.inRewindPicker()) return null;
    const view = screen.alternateFrame();
    if (!view) return null;
    const box = codexComposerBox(view.rows, view.cols);
    if (!box || view.rows[box.first][0].dim) return null;
    const history = view.rows.slice(0, box.first - 1).map(row => row.map(cell => cell.ch).join("")).join(" ");
    return flat(history).endsWith(REVERTED) || null;
  });
}

function waitForFrame(screen: CodexTerminalScreen, timeout: number, match: () => boolean | null): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (matched: boolean) => {
      unsubscribe();
      clearTimeout(timer);
      resolve(matched);
    };
    const check = (closed = false) => {
      if (closed) return finish(false);
      const matched = match();
      if (matched !== null) finish(matched);
    };
    const timer = setTimeout(() => finish(false), timeout);
    const unsubscribe = screen.onFrame(check);
    check();
  });
}
