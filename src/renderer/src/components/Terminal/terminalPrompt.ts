import type { Terminal } from "@xterm/xterm";
import { agentUiPresent, codexComposerSparkle, type PublicAgentRuntime } from "@shared/agent-patterns";

const terminals = new Map<string, Terminal>();

export function registerDraftTerminal(paneId: string, term: Terminal) {
  terminals.set(paneId, term);
  return () => { if (terminals.get(paneId) === term) terminals.delete(paneId); };
}

export function draftTerminal(paneId: string) {
  return terminals.get(paneId);
}

// The foreground process alone cannot distinguish a prompt from a login,
// picker, or native draft. Check the current caret, box and footer together.
// No characters from the screen ever become part of the shared draft.
export function emptyAgentPrompt(term: Terminal, runtime: PublicAgentRuntime): boolean {
  const b = term.buffer.active;
  const { cursorY: y, cursorX: x, baseY } = b;
  if (b.viewportY !== baseY || term.hasSelection() || y < 1 || y >= term.rows - 1) return false;
  const line = (row: number) => b.getLine(baseY + row)?.translateToString(true) ?? "";
  const rule = (row: number) => /^─+$/.test(line(row)) && line(row).length >= term.cols * 0.8;
  const footer: string[] = [];
  for (let row = y + 1; row < term.rows; row++) {
    const value = line(row).trim();
    if (value) footer.push(value);
    if (footer.length > 5) return false;
  }
  const hints = footer.join("\n");
  if (/(?:password|api key|sign in|to cancel|to select|to navigate|to interrupt|to submit|-- NORMAL --)/i.test(hints)) return false;
  if (runtime === "pi") {
    return x === 0 && !line(y) && rule(y - 1) && rule(y + 1) && agentUiPresent("pi", footer.at(-1) ?? "");
  }
  const row = b.getLine(baseY + y);
  if (!row || x !== 2 || !agentUiPresent(runtime, hints)) return false;
  if (runtime === "claude") {
    if (!rule(y - 1) || !rule(y + 1) || !/^❯/.test(line(y))) return false;
  } else if (runtime === "codex") {
    if (!/^›/.test(line(y)) || row.getCell(0)?.isDim()) return false;
    if (rule(y - 1) || rule(y + 1)) {
      if (!rule(y - 1) || !rule(y + 1)) return false;
    } else {
      const shade = row.getCell(0)?.getBgColor() ?? -1;
      // The first blank continuation of a multi-line draft isn't the
      // bottom of the box. Its fill continues onto the following row.
      if (shade >= 0 && b.getLine(baseY + y + 2)?.getCell(0)?.getBgColor() === shade) return false;
      for (const index of [y - 1, y + 1]) {
        const padding = b.getLine(baseY + index);
        if (!padding) return false;
        const cell = b.getNullCell();
        for (let col = 0; col < padding.length; col++) {
          if (!padding.getCell(col, cell) || cell.getBgColor() !== shade ||
              (cell.getChars().trim() && !codexComposerSparkle(cell.getChars(), cell.getFgColor()))) return false;
        }
      }
    }
  } else if (!/^[›❯>]/.test(line(y)) || !/\?\s*for shortcuts/i.test(hints)) return false;
  // Claude inverts the first character of its dim suggestion under the caret.
  let inverted = false;
  let dim = false;
  for (let col = 1; col < row.length; col++) {
    const cell = row.getCell(col);
    if (!cell?.getChars().trim()) continue;
    if (runtime === "codex" && codexComposerSparkle(cell.getChars(), cell.getFgColor())) continue;
    if (cell.isDim()) dim = true;
    else if (col === x && cell.isInverse() && runtime === "claude") inverted = true;
    else return false;
  }
  return !inverted || dim;
}

export function startsSharedDraft(text: string) {
  return !!text.trim() && text.length <= 32_000 && !/^[\/@!#$?:>\\]|\p{Cc}/u.test(text.replace(/\r?\n/g, "").trimStart());
}
