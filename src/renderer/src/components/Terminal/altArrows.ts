const MAC: Record<string, string> = { ArrowLeft: "\x1bb", ArrowRight: "\x1bf" };
const OTHER: Record<string, string> = {
  ArrowLeft: "\x1b[1;5D", ArrowRight: "\x1b[1;5C", ArrowUp: "\x1b[1;5A", ArrowDown: "\x1b[1;5B",
};

/**
 * What Alt+arrow alone sends: a jump by word. xterm 6 dropped this mapping, and
 * the plain sequence it sends now is bound to nothing in a default bash or zsh.
 */
export function altArrowWordJump(
  event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "shiftKey" | "metaKey">,
  mac = /Mac/.test(navigator.platform),
): string | null {
  if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return null;
  return (mac ? MAC : OTHER)[event.key] ?? null;
}
