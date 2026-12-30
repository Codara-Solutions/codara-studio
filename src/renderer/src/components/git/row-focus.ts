import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listKeyTarget, survivingNeighbour } from "../../lib/listKeyboard";

// Keyboard focus in Source Control's lists: which row holds the one Tab stop,
// when a row shows the actions the mouse gets on hover, and where focus goes
// when the control or the row that had it is gone.

function nothingFocused(): boolean {
  return document.activeElement === null || document.activeElement === document.body;
}

/**
 * True while focus the keyboard put there is inside the element. A click also
 * leaves focus on a row, and that must not pin its actions open.
 */
export function useKeyboardWithin(): [
  boolean,
  { onFocus: (event: React.FocusEvent<HTMLElement>) => void; onBlur: (event: React.FocusEvent<HTMLElement>) => void },
] {
  const [within, setWithin] = useState(false);
  const props = useMemo(
    () => ({
      onFocus: (event: React.FocusEvent<HTMLElement>) => {
        if (event.target.matches(":focus-visible")) setWithin(true);
      },
      onBlur: (event: React.FocusEvent<HTMLElement>) => {
        // Another window took focus: the element gets it back with this one,
        // so the button that has it must stay mounted.
        if (document.activeElement === event.target) return;
        if (!event.currentTarget.contains(event.relatedTarget)) setWithin(false);
      },
    }),
    [],
  );
  return [within, props];
}

/**
 * An action disables or removes its own button while it runs, which drops
 * focus on the page. Run from the keyboard (a click without a pointer), it
 * leaves focus on the row or header it belongs to instead.
 */
export function focusAfterKeyboardAction(event: React.MouseEvent, owner: HTMLElement | null): void {
  if (event.detail === 0) owner?.focus({ preventScroll: true });
}

/**
 * One Tab stop for a list whose rows carry `data-scm-row`: the row last
 * focused, else `preferred`, else the first. The arrows, Home and End move
 * between rows, and a row that leaves the list hands focus to its neighbour.
 */
export function useRovingRows(
  keys: string[],
  preferred: string | null,
): { tabKey: string | null; listProps: React.HTMLAttributes<HTMLElement> & { ref: React.RefObject<HTMLDivElement> } } {
  const ref = useRef<HTMLDivElement>(null);
  const [lastKey, setLastKey] = useState<string | null>(null);
  // The row the keyboard is in. Removing a focused row sends no blur, so this
  // still names it after it is gone.
  const keyboardKey = useRef<string | null>(null);
  const previousKeys = useRef(keys);

  const tabKey =
    lastKey !== null && keys.includes(lastKey)
      ? lastKey
      : preferred !== null && keys.includes(preferred)
        ? preferred
        : (keys[0] ?? null);

  const focusRow = useCallback((key: string) => {
    ref.current?.querySelector<HTMLElement>(`[data-scm-row="${CSS.escape(key)}"]`)?.focus();
  }, []);

  useLayoutEffect(() => {
    const before = previousKeys.current;
    previousKeys.current = keys;
    const lost = keyboardKey.current;
    if (lost === null || keys.includes(lost)) return;
    keyboardKey.current = null;
    const next = survivingNeighbour(before, new Set(keys), lost);
    if (next !== null && nothingFocused()) focusRow(next);
  }, [keys, focusRow]);

  return {
    tabKey,
    listProps: {
      ref,
      onFocus: (event) => {
        const key = rowKeyOf(event.target);
        // A list inside a row's own detail has rows and a Tab stop of its own.
        if (key === null || !keys.includes(key)) return;
        setLastKey(key);
        keyboardKey.current = event.target.matches(":focus-visible") ? key : null;
      },
      onBlur: () => {
        keyboardKey.current = null;
      },
      onKeyDown: (event) => {
        const from = (event.target as HTMLElement).dataset.scmRow;
        if (from === undefined || event.defaultPrevented || !keys.includes(from)) return;
        const target = listKeyTarget(event, keys.indexOf(from), keys.length);
        if (target === null) return;
        event.preventDefault();
        focusRow(keys[target]);
      },
    },
  };

  function rowKeyOf(target: EventTarget): string | null {
    // A row's own button carries the key, or sits beside the one that does.
    let element = target instanceof HTMLElement ? target : null;
    while (element && element !== ref.current) {
      const key =
        element.dataset.scmRow ?? element.querySelector<HTMLElement>("[data-scm-row]")?.dataset.scmRow;
      if (key !== undefined) return key;
      element = element.parentElement;
    }
    return null;
  }
}

/**
 * A section leaves the panel with its last file (staged, discarded,
 * committed). When the keyboard was inside, the first section still there
 * takes focus.
 */
export function useSectionFocusHandover(ref: React.RefObject<HTMLElement>): void {
  const panel = useRef<HTMLElement | null>(null);
  // The layout cleanup runs while the section is still in the page, the
  // effect cleanup once it is gone.
  useLayoutEffect(() => {
    const section = ref.current;
    return () => {
      const focused = document.activeElement;
      panel.current =
        section && focused && section.contains(focused) && focused.matches(":focus-visible")
          ? section.parentElement
          : null;
    };
  }, [ref]);
  useEffect(
    () => () => {
      if (nothingFocused()) {
        panel.current?.querySelector<HTMLElement>("[data-scm-section-toggle]")?.focus();
      }
    },
    [],
  );
}
