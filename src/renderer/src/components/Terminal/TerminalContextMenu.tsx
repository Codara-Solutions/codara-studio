import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { normalizeTerminalRightClick, terminalRightClickAction } from "@shared/terminal-right-click";
import { usePreferences } from "../../preferences/usePreferences";
import { setTerminalContextMenuHandler, type TerminalContextMenuRequest } from "./terminal-context-menu";

// The terminal's right-click menu: Copy and Paste. Opened by
// Shift+right-click, or by a plain right-click when Settings says so.

/** Rendered once by App. */
export default function TerminalContextMenuHost() {
  const { preferences } = usePreferences();
  const pref = useRef(normalizeTerminalRightClick(preferences.terminalRightClick));
  pref.current = normalizeTerminalRightClick(preferences.terminalRightClick);
  const [menu, setMenu] = useState<TerminalContextMenuRequest | null>(null);

  useEffect(
    () =>
      setTerminalContextMenuHandler((request) => {
        if (request.readOnly) return false;
        const action = terminalRightClickAction(pref.current, {
          shiftKey: request.shiftKey,
          hasSelection: request.selection.length > 0,
        });
        if (action !== "menu") return false;
        setMenu(request);
        return true;
      }),
    [],
  );

  const close = useCallback(() => setMenu(null), []);
  return menu ? <TerminalContextMenu request={menu} onClose={close} /> : null;
}

function TerminalContextMenu({ request, onClose }: { request: TerminalContextMenuRequest; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const previous = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pad = 8;
    const rect = el.getBoundingClientRect();
    setPos({
      left: Math.max(pad, Math.min(request.x, window.innerWidth - rect.width - pad)),
      top: Math.max(pad, Math.min(request.y, window.innerHeight - rect.height - pad)),
    });
  }, [request.x, request.y]);

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      onClose();
    };
    const onBlur = () => onClose();
    // Escape closes the menu wherever the keyboard is, and never reaches the
    // terminal underneath. Capture phase, ahead of xterm, which consumes it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A dialog opened over the menu (the jump palette) closes first.
      if (event.target instanceof Element && event.target.closest('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      const el = previous.current;
      if (el?.isConnected) window.requestAnimationFrame(() => el.focus());
    };
    // Capture phase: panes stop mousedown from bubbling.
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onBlur);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onBlur);
    };
  }, [onClose]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      ref.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const backToTerminal = () => {
    onClose();
    const el = previous.current;
    if (el?.isConnected) window.requestAnimationFrame(() => el.focus());
  };
  const items: { label: string; disabled?: boolean; run: () => void }[] = [
    { label: "Copy", disabled: !request.selection, run: request.copy },
    { label: "Paste", run: request.paste },
  ];

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])];
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "Home" ? 0
      : event.key === "End" ? rows.length - 1
      : event.key === "ArrowDown" ? (index + 1) % rows.length
      : (index - 1 + rows.length) % rows.length;
    rows[next]?.focus();
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label="Terminal"
      className="spark-menu spark-glass"
      data-testid="terminal-context-menu"
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
      style={{
        position: "fixed",
        left: pos?.left ?? request.x,
        top: pos?.top ?? request.y,
        zIndex: 140,
        width: 180,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className="spark-menu-item"
          aria-disabled={item.disabled || undefined}
          onClick={() => {
            if (item.disabled) return;
            item.run();
            backToTerminal();
          }}
          style={{ padding: "6px 10px" }}
        >
          {item.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
