import type { KeyboardEvent, MouseEvent } from "react";

// A mouse press focuses the line (it takes Tab focus), so the terminal he was
// typing in would lose its keys, and his next Enter would press the line
// again. The terminal he typed in before the press gets them back. One at a
// time: a press is one pointer down and its click.
let terminalBefore: HTMLElement | null = null;

const TERMINAL_INPUT = "textarea[data-pane-chat-composer], .xterm-helper-textarea";

function paneOf(element: Element): string | null {
  return element.closest("[data-terminal-pane-id]")?.getAttribute("data-terminal-pane-id") ?? null;
}

/**
 * Where his keys go after a press that showed `shownPane`. A press that made
 * another pane of the tab the active one would leave the keys in the old pane
 * while the new one looks active: his "yes" and Enter would run in a shell. The
 * shown pane's terminal takes them instead; in another tab, that pane focuses
 * itself once it is drawn.
 */
function giveKeysBack(terminal: HTMLElement | null, shownPane: string | null | void): void {
  if (!terminal?.isConnected) return;
  if (!shownPane || paneOf(terminal) === shownPane) {
    terminal.focus({ preventScroll: true });
    return;
  }
  for (const input of document.querySelectorAll<HTMLElement>(TERMINAL_INPUT)) {
    if (paneOf(input) === shownPane && input.isConnected && input.getClientRects().length) {
      input.focus({ preventScroll: true });
      return;
    }
  }
}

/**
 * A line he can press to see it in the terminal, with Enter or Space too. A
 * link in it opens instead, and a press that ends a text selection is none.
 * Pressing never keeps the keyboard from the terminal he was typing in.
 * `onPress` returns the pane it shows, when it shows one.
 */
export function pressable(onPress: () => string | null | void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onPointerDown: () => {
      const active = document.activeElement;
      terminalBefore = active instanceof HTMLElement && active.matches(TERMINAL_INPUT) ? active : null;
    },
    onClick: (event: MouseEvent) => {
      const terminal = terminalBefore;
      terminalBefore = null;
      if ((event.target as Element).closest("a")) return;
      // The innermost line answers, not the answer around a "+ New" line.
      event.stopPropagation();
      // Focusing the terminal now would drop the words he just selected.
      if (window.getSelection()?.toString()) return;
      giveKeysBack(terminal, onPress());
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      onPress();
    },
  };
}
