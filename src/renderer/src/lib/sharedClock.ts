import { useSyncExternalStore } from "react";

// Shared visibility-aware wall clocks backed by useSyncExternalStore.
// One timer per cadence serves every mounted consumer instead of spawning a
// separate setInterval per workspace row or run card, and pauses completely
// while the window is hidden.

interface ClockChannel {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
}

function createSharedClock(intervalMs: number): ClockChannel {
  const listeners = new Set<() => void>();
  let now = Date.now();
  let timer: number | null = null;
  let visibilityWired = false;

  const emit = () => {
    now = Date.now();
    for (const listener of listeners) {
      listener();
    }
  };

  const stopTimer = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };

  const startTimer = () => {
    if (timer !== null || listeners.size === 0) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        stopTimer();
        return;
      }
      emit();
    }, intervalMs);
  };

  const onVisibilityChange = () => {
    if (listeners.size === 0) return;
    if (document.visibilityState === "visible") {
      emit();
      startTimer();
    } else {
      stopTimer();
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    const first = listeners.size === 0;
    listeners.add(listener);
    if (first && typeof window !== "undefined") {
      const fresh = Date.now();
      const moved = fresh !== now;
      now = fresh;
      startTimer();
      if (!visibilityWired && typeof document !== "undefined") {
        visibilityWired = true;
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
      if (moved) listener();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        stopTimer();
        if (visibilityWired && typeof document !== "undefined") {
          visibilityWired = false;
          document.removeEventListener("visibilitychange", onVisibilityChange);
        }
      }
    };
  };

  // Pure snapshot read: never mutates `now` during render so React's
  // tear-detection always sees a consistent value across repeated calls.
  const getSnapshot = (): number => now;

  return { subscribe, getSnapshot };
}

const clock1s = createSharedClock(1_000);
const clock30s = createSharedClock(30_000);

const noopSubscribe = () => () => undefined;

/**
 * Subscribe to the shared 1-second visibility-aware clock when `enabled` is true.
 * Returns a timestamp in ms; when disabled, holds no timer subscription.
 */
export function useShared1sClock(enabled = true): number {
  return useSyncExternalStore(
    enabled ? clock1s.subscribe : noopSubscribe,
    clock1s.getSnapshot,
    clock1s.getSnapshot,
  );
}

/**
 * Subscribe to the shared 30-second visibility-aware clock when `enabled` is true.
 * Returns a timestamp in ms; when disabled, holds no timer subscription.
 */
export function useShared30sClock(enabled = true): number {
  return useSyncExternalStore(
    enabled ? clock30s.subscribe : noopSubscribe,
    clock30s.getSnapshot,
    clock30s.getSnapshot,
  );
}
