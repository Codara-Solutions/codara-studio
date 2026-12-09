import type { KeyboardEvent, MouseEvent } from "react";

// A mouse press focuses the line (it takes Tab focus), so the terminal he was
// typing in would lose its keys, and his next Enter would press the line
// again. The terminal he typed in before the press gets them back. One at a
// time: a press is one pointer down and its click.
let terminalBefore: HTMLElement | null = null;

const TERMINAL_INPUT = ".xterm-helper-textarea";

/**
 * A line he can press to see it in the terminal, with Enter or Space too. A
 * link in it opens instead, and a press that ends a text selection is none.
 * Pressing never keeps the keyboard from the terminal he was typing in.
 */
export function pressable(onPress: () => void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onPointerDown: () => {
      const active = document.activeElement;
      terminalBefore = active instanceof HTMLElement && active.matches(TERMINAL_INPUT) ? active : null;
    },
    onClick: (event: MouseEvent) => {
      if ((event.target as Element).closest("a")) return;
      // The innermost line answers, not the answer around a "+ New" line.
      event.stopPropagation();
      // Focusing the terminal now would drop the words he just selected.
      if (window.getSelection()?.toString()) return;
      onPress();
      const terminal = terminalBefore;
      terminalBefore = null;
      if (terminal?.isConnected) terminal.focus({ preventScroll: true });
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      onPress();
    },
  };
}
