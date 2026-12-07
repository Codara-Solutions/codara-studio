import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { commandAriaKeys, commandKeys } from "../../shortcuts/bindings";
import { useBindingTable } from "../../shortcuts/BindingTableContext";
import type { CommandId } from "../../shortcuts/commands";
import { createTipTimer } from "./tooltip-timing";
import "./tooltip.css";

// One tooltip for the app's icon buttons: the control's name and, when it
// runs a command of the shortcuts registry, that command's keys as bound now.
// A control opts in by spreading useTip() on itself; TooltipHost (mounted once
// by App) listens on the document, so controls carry no handlers of their own
// and memoized ones need not re-render to show it. The tooltip is decoration:
// the control keeps its aria-label, and aria-keyshortcuts carries the keys.

const TIP_ATTR = "data-tip";
const KEYS_ATTR = "data-tip-keys";
const EDGE_PX = 6;
const GAP_PX = 6;

export interface TipProps {
  "data-tip": string;
  "data-tip-keys"?: string;
  "aria-keyshortcuts"?: string;
  title: "";
}

/** Props for a control that shows `label` and, given a command, its keys. Replaces `title`. */
export function useTip(label: string, command?: CommandId): TipProps {
  const table = useBindingTable();
  return useMemo(() => {
    // An empty title stops the browser showing an ancestor's title (a tab's
    // path behind its close button) next to this tooltip.
    if (!command) return { [TIP_ATTR]: label, title: "" };
    const keys = commandKeys(table, command);
    return {
      [TIP_ATTR]: label,
      [KEYS_ATTR]: keys.length ? keys.join(" ") : undefined,
      "aria-keyshortcuts": commandAriaKeys(table, command),
      title: "",
    };
  }, [label, command, table]);
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);

function tipTarget(node: EventTarget | null): HTMLElement | null {
  return node instanceof Element ? (node.closest(`[${TIP_ATTR}]`) as HTMLElement | null) : null;
}

export default function TooltipHost() {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const [, setRevision] = useState(0);
  const dismissRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const timer = createTipTimer<HTMLElement>(setTarget);
    dismissRef.current = () => timer.dismiss();
    // A pressed or Escaped control stays quiet until the pointer or focus
    // leaves it, so the tooltip does not come back over the menu it opened.
    let quiet: HTMLElement | null = null;
    let hovered: HTMLElement | null = null;

    const enter = (el: HTMLElement | null) => {
      if (el && el !== quiet && el.getAttribute(TIP_ATTR)) timer.enter(el);
    };
    const onOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const shown = timer.shown();
      if (shown && !shown.isConnected) timer.dismiss();
      const el = tipTarget(event.target);
      if (el === hovered) return;
      if (hovered) timer.leave(hovered);
      if (hovered === quiet) quiet = null;
      hovered = el;
      enter(el);
    };
    const onOut = (event: PointerEvent) => {
      const shown = timer.shown();
      if (shown && !shown.isConnected) timer.dismiss();
      if (!hovered || (event.relatedTarget instanceof Node && hovered.contains(event.relatedTarget))) return;
      timer.leave(hovered);
      if (hovered === quiet) quiet = null;
      hovered = null;
    };
    const onFocusIn = (event: FocusEvent) => {
      const el = tipTarget(event.target);
      // Keyboard focus only: a click focuses the control too, and the press
      // has just hidden the tooltip.
      if (el && el === event.target && el.matches(":focus-visible")) enter(el);
    };
    const onFocusOut = (event: FocusEvent) => {
      const el = tipTarget(event.target);
      if (!el || el === hovered) return;
      timer.leave(el);
      if (el === quiet) quiet = null;
    };
    const silence = () => {
      quiet = timer.shown() ?? hovered;
      timer.dismiss();
    };
    // Any key but a lone modifier is a press too (Enter or Space on a focused
    // control, Escape, a shortcut that closes the tab under the pointer).
    const onKey = (event: KeyboardEvent) => {
      if (!MODIFIER_KEYS.has(event.key)) silence();
    };
    const onScroll = (event: Event) => {
      const shown = timer.shown();
      const scrolled = event.target;
      if (!shown) return;
      if (!shown.isConnected || scrolled === document || (scrolled instanceof Node && scrolled.contains(shown))) {
        timer.dismiss();
      }
    };
    const onBlur = () => timer.dismiss();

    document.addEventListener("pointerover", onOver, true);
    document.addEventListener("pointerout", onOut, true);
    document.addEventListener("pointerdown", silence, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("blur", onBlur);
    return () => {
      timer.dismiss();
      document.removeEventListener("pointerover", onOver, true);
      document.removeEventListener("pointerout", onOut, true);
      document.removeEventListener("pointerdown", silence, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // While a tooltip is up: it goes with its control (a closed tab's x), and
  // follows a name that changes under it (an automation starting). Observe only
  // the target's attributes and direct child-list changes along its own parent
  // chain (never a document.body subtree scan, which wakes on every terminal,
  // chat, or Virtuoso DOM update).
  useEffect(() => {
    if (!target) return;
    const observer = new MutationObserver((records) => {
      if (!target.isConnected) dismissRef.current();
      else if (records.some((record) => record.type === "attributes")) setRevision((n) => n + 1);
    });
    observer.observe(target, { attributes: true, attributeFilter: [TIP_ATTR, KEYS_ATTR] });
    let ancestor: Node | null = target.parentNode;
    for (
      let depth = 0;
      depth < 6 && ancestor && ancestor !== document.body && ancestor !== document;
      depth += 1
    ) {
      observer.observe(ancestor, { childList: true });
      ancestor = ancestor.parentNode;
    }
    return () => observer.disconnect();
  }, [target]);

  // Below the control, or above it when the window ends first; never past an
  // edge of the window.
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!tip || !target) return;
    const anchor = target.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    const maxLeft = window.innerWidth - width - EDGE_PX;
    const left = Math.max(EDGE_PX, Math.min(anchor.left + anchor.width / 2 - width / 2, maxLeft));
    const below = anchor.bottom + GAP_PX;
    const top =
      below + height <= window.innerHeight - EDGE_PX
        ? below
        : Math.max(EDGE_PX, anchor.top - GAP_PX - height);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  });

  if (!target || !target.isConnected) return null;
  const label = target.getAttribute(TIP_ATTR) ?? "";
  const keys = target.getAttribute(KEYS_ATTR)?.split(" ").filter(Boolean) ?? [];
  return createPortal(
    <div ref={tipRef} className="spark-tip" aria-hidden data-testid="tooltip">
      <span className="spark-tip__label">{label}</span>
      {keys.length > 0 && (
        <span className="spark-tip__keys">
          {keys.map((key, index) => (
            <kbd key={index} className="spark-kbd">
              {key}
            </kbd>
          ))}
        </span>
      )}
    </div>,
    document.body,
  );
}
