// Keyboard rules shared by the Explorer tree and Source Control's change
// lists. No React and no DOM, so scripts/test-list-keyboard.cjs runs them as
// they are.

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
}

/** What a tree key needs to know of a row; null for a row that is only an input. */
export interface TreeKeyRow {
  depth: number;
  isDir: boolean;
  open: boolean;
}

export type TreeKeyAction =
  /** `select`: the row alone, everything from the anchor to it, or nothing. */
  | { type: "move"; index: number; select: "row" | "range" | "keep" }
  | { type: "expand" | "collapse" | "activate" | "toggle-selected" | "menu" }
  /** The tree owns the key but has nothing to do: it must not scroll the list. */
  | { type: "none" };

/** The Menu key, or Shift+F10 on keyboards without one. */
export function isMenuKey(press: KeyPress): boolean {
  if (press.ctrlKey || press.metaKey || press.altKey) return false;
  return press.key === "ContextMenu" || (press.key === "F10" && press.shiftKey);
}

/** A held Enter or Space, which must not run (or confirm) an action again. */
export function isHeldActivation(press: Pick<KeyPress, "key" | "repeat">): boolean {
  return press.repeat && (press.key === "Enter" || press.key === " ");
}

/**
 * What a key does in the tree, or null when the key is not the tree's.
 * `index` is the current row, -1 for none; a first move then lands on
 * `start`. Ctrl+PageUp and Ctrl+PageDown stay the tab strip's.
 */
export function treeKeyAction(
  press: KeyPress,
  rows: ReadonlyArray<TreeKeyRow | null>,
  index: number,
  start: number,
  pageSize: number,
): TreeKeyAction | null {
  if (isMenuKey(press)) return press.repeat ? { type: "none" } : { type: "menu" };
  if (press.altKey) return null;
  const mod = press.ctrlKey || press.metaKey;
  const row = index >= 0 ? rows[index] : null;

  // The nearest real row at or past `from`, walking by `step`.
  const settle = (from: number, step: 1 | -1): number => {
    for (let i = from; i >= 0 && i < rows.length; i += step) if (rows[i]) return i;
    return -1;
  };
  const moveTo = (target: number): TreeKeyAction =>
    target < 0
      ? { type: "none" }
      : { type: "move", index: target, select: press.shiftKey ? "range" : mod ? "keep" : "row" };
  const moveBy = (delta: number): TreeKeyAction => {
    if (!row) return moveTo(start);
    const step = delta > 0 ? 1 : -1;
    const wanted = Math.max(0, Math.min(rows.length - 1, index + delta));
    // Past an input row at the very edge there is no row that way: stay.
    const target = settle(wanted, step);
    return moveTo(target < 0 ? settle(wanted, step === 1 ? -1 : 1) : target);
  };

  switch (press.key) {
    case "ArrowDown":
      return moveBy(1);
    case "ArrowUp":
      return moveBy(-1);
    case "PageDown":
      return mod ? null : moveBy(pageSize);
    case "PageUp":
      return mod ? null : moveBy(-pageSize);
    case "Home":
      return moveTo(settle(0, 1));
    case "End":
      return moveTo(settle(rows.length - 1, -1));
    case "ArrowRight": {
      if (mod || press.shiftKey) return null;
      if (!row?.isDir) return { type: "none" };
      if (!row.open) return { type: "expand" };
      const child = settle(index + 1, 1);
      return child >= 0 && rows[child]!.depth > row.depth ? moveTo(child) : { type: "none" };
    }
    case "ArrowLeft": {
      if (mod || press.shiftKey) return null;
      if (!row) return { type: "none" };
      if (row.isDir && row.open) return { type: "collapse" };
      for (let i = index - 1; i >= 0; i -= 1) {
        const above = rows[i];
        if (above && above.depth < row.depth) return moveTo(i);
      }
      return { type: "none" };
    }
    case "Enter":
      if (mod || press.shiftKey) return null;
      return row && !press.repeat ? { type: "activate" } : { type: "none" };
    case " ":
      if (press.shiftKey) return null;
      if (!row || press.repeat) return { type: "none" };
      return { type: mod ? "toggle-selected" : "activate" };
    default:
      return null;
  }
}

/** Where ArrowUp, ArrowDown, Home and End go in a plain list, or null. */
export function listKeyTarget(press: KeyPress, index: number, length: number): number | null {
  if (press.ctrlKey || press.metaKey || press.shiftKey || press.altKey || length === 0) return null;
  switch (press.key) {
    case "ArrowDown":
      return Math.min(index + 1, length - 1);
    case "ArrowUp":
      return Math.max(index - 1, 0);
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

/** Where a menu key goes; the arrows wrap around, as in the platform's menus. */
export function menuKeyTarget(key: string, index: number, length: number): number | null {
  if (length === 0) return null;
  switch (key) {
    case "ArrowDown":
      return (index + 1) % length;
    case "ArrowUp":
      return index <= 0 ? length - 1 : index - 1;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

/**
 * The row that takes over from one that left the list: the next one still
 * there, else the closest one before it. Null when `lost` was never listed or
 * nothing of the old list is left.
 */
export function survivingNeighbour(
  before: readonly string[],
  now: ReadonlySet<string>,
  lost: string,
): string | null {
  const at = before.indexOf(lost);
  if (at === -1) return null;
  for (let i = at + 1; i < before.length; i += 1) if (now.has(before[i])) return before[i];
  for (let i = at - 1; i >= 0; i -= 1) if (now.has(before[i])) return before[i];
  return null;
}
