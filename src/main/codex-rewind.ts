import type { CodexTerminalScreen } from "./codex-terminal-screen";
import { codexComposerBox } from "./agent-composer-screen";

const REVERTED = "• Conversation reverted to this point. File changes are unchanged.";
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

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
