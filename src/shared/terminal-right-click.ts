/** What a right-click in a terminal does without Shift. */
export type TerminalRightClickPref = "paste" | "menu";

export function normalizeTerminalRightClick(value: unknown): TerminalRightClickPref {
  return value === "menu" ? "menu" : "paste";
}

// Plain right-click keeps the terminal's quick edit by default (copy the
// selection, otherwise paste), and Shift+right-click opens the menu. The
// "menu" preference swaps the two.
export function terminalRightClickAction(
  pref: TerminalRightClickPref,
  input: { shiftKey: boolean; hasSelection: boolean },
): "menu" | "copy" | "paste" {
  const menu = pref === "menu" ? !input.shiftKey : input.shiftKey;
  if (menu) return "menu";
  return input.hasSelection ? "copy" : "paste";
}
