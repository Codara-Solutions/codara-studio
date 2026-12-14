import { useEffect, useRef, useState } from "react";
import { SPLIT_HANDLE, WIDTH_HANDLE } from "./usePanelLayout";

interface ResizeHandleProps {
  // "col" sits between side-by-side panels and resizes width (drag horizontal);
  // "row" sits between stacked sections and resizes height (drag vertical).
  orientation: "col" | "row";
  onResizeStart?: () => void;
  // `delta` is the signed pixel distance the pointer has moved since the drag
  // started (clientX for "col", clientY for "row"). The parent integrates it
  // against a value snapshotted in onResizeStart, so there is no drift.
  onResize: (delta: number) => void;
  onResizeEnd?: () => void;
  // Preserve the hit area's footprint when a section is collapsed.
  disabled?: boolean;
  // Workspace accent, used for the dragging state only.
  accent?: string;
  ariaLabel: string;
  // Opt-in keyboard resizing: the divider takes focus and the arrow keys
  // move it by `delta` px (Shift for a bigger step), with the value read out.
  keyboard?: {
    onStep: (delta: number) => void;
    value: number;
    min: number;
    max: number;
  };
}

// During a drag we listen on `window` and drop a fixed full-viewport overlay,
// so the pointer stream survives the cursor crossing an iframe (the preview
// tab) or an xterm canvas, and the resize cursor holds for the whole gesture.
export function ResizeHandle({
  orientation,
  onResizeStart,
  onResize,
  onResizeEnd,
  disabled = false,
  accent,
  ariaLabel,
  keyboard,
}: ResizeHandleProps) {
  const isCol = orientation === "col";
  const hitSize = isCol ? WIDTH_HANDLE : SPLIT_HANDLE;
  const cursor = isCol ? "col-resize" : "row-resize";
  const accentColor = accent || "var(--accent)";

  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const startRef = useRef(0);

  // Latest callbacks via refs so the window-listener effect never resubscribes
  // mid-drag if the parent hands down a fresh callback identity per render.
  const resizeRef = useRef(onResize);
  const endRef = useRef(onResizeEnd);
  resizeRef.current = onResize;
  endRef.current = onResizeEnd;

  useEffect(() => {
    if (!dragging) return;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      setDragging(false);
      endRef.current?.();
    };
    const onMove = (event: PointerEvent) => {
      const pos = isCol ? event.clientX : event.clientY;
      resizeRef.current(pos - startRef.current);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") finish();
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", finish, true);
    window.addEventListener("mouseup", finish, true);
    window.addEventListener("blur", finish);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
      window.removeEventListener("mouseup", finish, true);
      window.removeEventListener("blur", finish);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [dragging, isCol]);

  if (disabled) return <div aria-hidden style={{ flex: `0 0 ${hitSize}px` }} />;

  const active = dragging || hover || focused;

  return (
    <div
      role="separator"
      aria-orientation={isCol ? "vertical" : "horizontal"}
      aria-label={ariaLabel}
      tabIndex={keyboard ? 0 : undefined}
      aria-valuenow={keyboard ? Math.round(keyboard.value) : undefined}
      aria-valuemin={keyboard ? Math.round(keyboard.min) : undefined}
      aria-valuemax={keyboard && Number.isFinite(keyboard.max) ? Math.round(keyboard.max) : undefined}
      onKeyDown={
        keyboard
          ? (event) => {
              const forward = isCol ? "ArrowRight" : "ArrowDown";
              const back = isCol ? "ArrowLeft" : "ArrowUp";
              if (event.key !== forward && event.key !== back) return;
              event.preventDefault();
              const step = event.shiftKey ? 64 : 16;
              keyboard.onStep(event.key === forward ? step : -step);
            }
          : undefined
      }
      onFocus={(event) => setFocused(event.currentTarget.matches(":focus-visible"))}
      onBlur={() => setFocused(false)}
      onPointerDown={(event) => {
        event.preventDefault();
        startRef.current = isCol ? event.clientX : event.clientY;
        setDragging(true);
        onResizeStart?.();
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        flex: `0 0 ${hitSize}px`,
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor,
        touchAction: "none",
        outline: "none",
        zIndex: 6,
        background: dragging
          ? `color-mix(in oklch, ${accentColor} 9%, transparent)`
          : "transparent",
        transition: "background var(--motion-fast) var(--ease-out)",
      }}
    >
      <div
        aria-hidden
        style={{
          borderRadius: 999,
          background: dragging || focused ? accentColor : "var(--muted)",
          opacity: active ? 1 : 0,
          transition: "opacity var(--motion-fast) var(--ease-out)",
          ...(isCol ? { width: 3, height: 32 } : { height: 3, width: 32 }),
        }}
      />
      {/* Full-viewport overlay so the drag survives iframes / xterm canvases. */}
      {dragging && <div style={{ position: "fixed", inset: 0, zIndex: 9999, cursor }} />}
    </div>
  );
}

export default ResizeHandle;
