import type { Terminal } from "@xterm/xterm";
import { isCodexRewindFooter } from "@shared/agent-patterns";

const listeners = new Set<() => void>();
const waiting = new Map<string, () => void>();

export function subscribeRewindStatus(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isRewinding(id: string): boolean {
  return waiting.has(id);
}

// Codex may keep the picker on screen while rebuilding a long conversation.
// This is visual feedback only. A repaint is not proof of a successful undo.
export function watchRewind(term: Terminal, id: string): (() => void) | undefined {
  const browsing = () => {
    const buffer = term.buffer.active;
    return buffer.type === "alternate" && isCodexRewindFooter(buffer.getLine(buffer.baseY + term.rows - 1)?.translateToString(true));
  };
  if (!browsing()) return;
  const show = setTimeout(() => {
    waiting.set(id, finish);
    listeners.forEach(listener => listener());
  }, 180);
  const timeout = setTimeout(finish, 30_000);
  const painted = term.onWriteParsed(() => { if (!browsing()) finish(); });
  function finish() {
    clearTimeout(show);
    clearTimeout(timeout);
    painted.dispose();
    if (waiting.get(id) !== finish) return;
    waiting.delete(id);
    listeners.forEach(listener => listener());
  }
  return finish;
}
