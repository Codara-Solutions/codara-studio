import type { CodexTerminalScreen } from "./codex-terminal-screen";
import { codexComposerBox, readComposer } from "./agent-composer-screen";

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
      history.endsWith("• Conversation reverted to this point. File changes are unchanged.")) return "reverted";
  return "other";
}

export function waitForRewindFrame(screen: CodexTerminalScreen, prompt: string, expected: RewindFrame, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (matched: boolean) => {
      unsubscribe();
      clearTimeout(timer);
      resolve(matched);
    };
    const check = (closed = false) => {
      if (closed) return finish(false);
      const frame = rewindFrame(screen, prompt);
      if (frame === expected) finish(true);
      else if (frame === "other" && expected !== "empty") finish(false);
    };
    const timer = setTimeout(() => finish(false), timeout);
    const unsubscribe = screen.onFrame(check);
    check();
  });
}
