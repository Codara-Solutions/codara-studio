// When the shared tooltip shows. The first one waits TIP_DELAY_MS so a pointer
// passing over the chrome does not flash labels; once one has shown, the next
// control the pointer reaches shows at once, as long as it arrives within
// TIP_SKIP_MS of the last tooltip going away. After that pause the wait applies
// again. Kept free of the DOM so a suite can drive it on a fake clock.

export const TIP_DELAY_MS = 500;
export const TIP_SKIP_MS = 300;

export interface TipClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface TipTimer<T> {
  /** The pointer or keyboard focus reached `target`. */
  enter(target: T): void;
  /** It left `target`; ignored when another target has taken over since. */
  leave(target: T): void;
  /** A press, Escape or a scroll: hide now and drop any pending show. */
  dismiss(): void;
  shown(): T | null;
}

export function createTipTimer<T>(
  onChange: (shown: T | null) => void,
  options: { delayMs?: number; skipMs?: number; clock?: TipClock } = {},
): TipTimer<T> {
  const delayMs = options.delayMs ?? TIP_DELAY_MS;
  const skipMs = options.skipMs ?? TIP_SKIP_MS;
  const clock: TipClock = options.clock ?? {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  let shown: T | null = null;
  let pending: { target: T; handle: unknown } | null = null;
  let hiddenAt = Number.NEGATIVE_INFINITY;

  const cancel = () => {
    if (pending) clock.clearTimeout(pending.handle);
    pending = null;
  };
  const show = (target: T) => {
    cancel();
    shown = target;
    onChange(target);
  };
  const hide = () => {
    cancel();
    if (shown === null) return;
    shown = null;
    hiddenAt = clock.now();
    onChange(null);
  };

  return {
    enter(target) {
      if (shown === target || pending?.target === target) return;
      if (shown !== null || clock.now() - hiddenAt < skipMs) {
        show(target);
        return;
      }
      cancel();
      pending = { target, handle: clock.setTimeout(() => show(target), delayMs) };
    },
    leave(target) {
      if (shown !== target && pending?.target !== target) return;
      hide();
    },
    dismiss: hide,
    shown: () => shown,
  };
}
