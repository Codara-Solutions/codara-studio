interface TerminalViewportLike {
  element?: HTMLElement;
  rows?: number;
  buffer: {
    active: {
      baseY: number;
      viewportY: number;
    };
  };
  scrollToBottom: () => void;
  scrollToLine: (line: number) => void;
}

interface ViewportPosition {
  line: number;
  atBottom: boolean;
}

const USER_INPUT_SETTLE_MS = 250;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Keep layout-generated scroll events from replacing the last visible position. */
export function createTerminalViewportRecovery(
  terminal: TerminalViewportLike,
  isVisible: () => boolean,
) {
  let position: ViewportPosition = { line: 0, atBottom: true };
  let suspended = false;
  let following = true;
  let recovering = false;
  let restoring = false;
  let disposed = false;
  let pointerDragging = false;
  let recoveryTimer: number | null = null;
  let settleTimer: number | null = null;
  let lastUserInputAt = 0;
  let userInputSeq = 0;
  const viewport = terminal.element?.querySelector<HTMLElement>(".xterm-viewport");
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  const cancelRecoveryTimer = () => {
    if (recoveryTimer !== null) window.clearTimeout(recoveryTimer);
    recoveryTimer = null;
  };
  const cancelSettleTimer = () => {
    if (settleTimer !== null) window.clearTimeout(settleTimer);
    settleTimer = null;
  };
  const cancelAllTimers = () => {
    cancelRecoveryTimer();
    cancelSettleTimer();
  };
  const remember = () => {
    if (disposed || suspended || recovering || !isVisible()) return;
    const buffer = terminal.buffer.active;
    position = { line: buffer.viewportY, atBottom: buffer.viewportY >= buffer.baseY };
  };
  const restore = () => {
    if (disposed || suspended || restoring || pointerDragging || (!recovering && !following) || !isVisible()) return;
    restoring = true;
    try {
      if (position.atBottom) terminal.scrollToBottom();
      else terminal.scrollToLine(Math.min(position.line, terminal.buffer.active.baseY));
      // xterm ignores some native scroll events during its own scrollbar sync.
      // scrollToBottom is a no-op if the buffer is already there, even when the
      // DOM scrollbar has reset to zero. Align both before the next event.
      const height = screen ? parseFloat(screen.style.height) : 0;
      if (viewport && height > 0 && terminal.rows) {
        const top = terminal.buffer.active.viewportY * height / terminal.rows;
        if (Math.abs(viewport.scrollTop - top) > 1) viewport.scrollTop = top;
      }
    } finally {
      restoring = false;
    }
  };
  const scheduleSettleCheck = (delayMs: number) => {
    const scheduledSeq = userInputSeq;
    settleTimer = window.setTimeout(() => {
      settleTimer = null;
      if (disposed || suspended || recovering) return;
      // More wheel/input events arrived while this settle timer was waiting:
      // re-arm once for the remaining quiet window instead of churning
      // clearTimeout/setTimeout on every 60-120 Hz wheel event.
      if (userInputSeq !== scheduledSeq) {
        const remaining = USER_INPUT_SETTLE_MS - (nowMs() - lastUserInputAt);
        if (remaining > 16) {
          scheduleSettleCheck(Math.ceil(remaining));
          return;
        }
      }
      remember();
      following = !pointerDragging && position.atBottom;
    }, delayMs);
  };
  const recover = () => {
    if (disposed || !isVisible()) return;
    cancelAllTimers();
    suspended = false;
    recovering = true;
    following = position.atBottom;
    restore();
    // xterm parses writes asynchronously, and the PTY resize is debounced by
    // 256 ms. Three early animation frames cannot cover the resulting redraw.
    // Bottom-follow survives this window: startup replay may arrive much later.
    recoveryTimer = window.setTimeout(() => {
      recoveryTimer = null;
      restore();
      recovering = false;
      remember();
    }, 500);
  };
  const observe = () => {
    if (restoring) return;
    if (recovering) {
      restore();
    } else if (following && !pointerDragging) {
      // Runs on every parsed write. Outside a recovery window xterm keeps its
      // own scrollbar in step while it follows the bottom, so the buffer
      // position is the only thing to check; restore() reads layout, and
      // doing that per write forced a synchronous layout per write.
      const buffer = terminal.buffer.active;
      if (buffer.viewportY < buffer.baseY) restore();
    } else {
      remember();
      // Back at the bottom outside a gesture (the user scrolled down, or
      // xterm scrolled there on a keystroke): follow again.
      if (settleTimer === null && !pointerDragging && !suspended && position.atBottom) {
        following = true;
      }
    }
  };
  const onPointerUp = () => {
    if (!pointerDragging) return;
    pointerDragging = false;
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    if (disposed || suspended || recovering) return;
    remember();
    if (settleTimer === null) following = position.atBottom;
  };
  const onPointerDown = () => {
    if (disposed) return;
    cancelRecoveryTimer();
    recovering = false;
    following = false;
    suspended = false;
    if (!pointerDragging) {
      pointerDragging = true;
      window.addEventListener("pointerup", onPointerUp, { passive: true });
      window.addEventListener("pointercancel", onPointerUp, { passive: true });
    }
    remember();
  };
  // Native scrolling suppresses xterm's public onScroll event. Register after
  // xterm's handler so wheel/scrollbar positions are captured from its buffer.
  viewport?.addEventListener("scroll", observe, { passive: true });
  viewport?.addEventListener("pointerdown", onPointerDown, { passive: true });
  return {
    recover,
    restore,
    observe,
    suspend() {
      cancelAllTimers();
      recovering = false;
      suspended = true;
    },
    userInput() {
      // Scrolling, selection and search take precedence over a pending repair.
      cancelRecoveryTimer();
      recovering = false;
      following = false;
      suspended = false;
      lastUserInputAt = nowMs();
      userInputSeq += 1;
      remember();
      // A click or keystroke at the bottom must not stop the follow for the
      // rest of the turn. Once the native gesture has settled, follow again
      // only if it left the viewport at the bottom.
      if (settleTimer === null) {
        scheduleSettleCheck(USER_INPUT_SETTLE_MS);
      }
    },
    restoreSnapshot(viewportFromBottom: number) {
      if (disposed) return;
      following = viewportFromBottom === 0;
      position = {
        line: Math.max(0, terminal.buffer.active.baseY - viewportFromBottom),
        atBottom: viewportFromBottom === 0,
      };
      recover();
    },
    distanceFromBottom() {
      return position.atBottom ? 0 : Math.max(0, terminal.buffer.active.baseY - position.line);
    },
    dispose() {
      disposed = true;
      cancelAllTimers();
      if (pointerDragging) {
        pointerDragging = false;
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerUp);
      }
      viewport?.removeEventListener("scroll", observe);
      viewport?.removeEventListener("pointerdown", onPointerDown);
    },
  };
}

/**
 * FitAddon and Terminal.resize can reset xterm's viewport while changing the
 * grid. Preserve bottom-follow for an active TUI, or the user's distance from
 * the bottom when they deliberately scrolled into history.
 */
export function preserveTerminalViewport<T>(
  terminal: TerminalViewportLike,
  resize: () => T,
): T {
  const before = terminal.buffer.active;
  const wasAtBottom = before.viewportY >= before.baseY;
  const distanceFromBottom = Math.max(0, before.baseY - before.viewportY);

  try {
    return resize();
  } finally {
    try {
      if (wasAtBottom) {
        terminal.scrollToBottom();
      } else {
        const after = terminal.buffer.active;
        terminal.scrollToLine(Math.max(0, after.baseY - distanceFromBottom));
      }
    } catch {
      // The terminal can be disposed during a late ResizeObserver callback.
    }
  }
}
