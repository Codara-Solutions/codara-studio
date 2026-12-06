// Decides when the main thread has frozen, from heartbeats it sends and the
// watchdog thread's own clock ticks. Runs inside the watchdog thread.
//
// Self-contained on purpose: hang-watchdog-worker.ts ships this function's
// source text into the worker (Function.prototype.toString), so it may use
// nothing from outside its own body.

export interface HangDetectorConfig {
  /** Silence after which the main thread counts as frozen. */
  thresholdMs: number;
  /** How often the watchdog thread calls tick(). */
  checkIntervalMs: number;
  /** A shorter silence reported once as "stalled"; 0 or absent: none. */
  stallThresholdMs?: number;
  now: () => number;
}

export type HangDetectorEvent =
  | { kind: "stalled"; startedAt: number; unresponsiveMs: number }
  | { kind: "detected"; startedAt: number; unresponsiveMs: number }
  | { kind: "ongoing"; unresponsiveMs: number }
  | { kind: "recovered"; durationMs: number };

export interface HangDetector {
  /** The main thread answered. Returns "recovered" when it ends a stall or a freeze. */
  heartbeat(): HangDetectorEvent | null;
  /** The watchdog's own clock. Returns "stalled" once per stall, "detected" once per freeze, then "ongoing". */
  tick(): HangDetectorEvent | null;
}

export function createHangDetector(config: HangDetectorConfig): HangDetector {
  let lastHeartbeatAt = config.now();
  let lastTickAt = lastHeartbeatAt;
  let frozen = false;
  let stalled = false;
  const stallMs = config.stallThresholdMs && config.stallThresholdMs < config.thresholdMs ? config.stallThresholdMs : 0;
  return {
    heartbeat() {
      const now = config.now();
      const silence = now - lastHeartbeatAt;
      lastHeartbeatAt = now;
      const ended = frozen || stalled;
      frozen = false;
      stalled = false;
      return ended ? { kind: "recovered", durationMs: silence } : null;
    },
    tick() {
      const now = config.now();
      const tickGap = now - lastTickAt;
      lastTickAt = now;
      if (frozen) return { kind: "ongoing", unresponsiveMs: now - lastHeartbeatAt };
      // The watchdog's own timer stalled as well, so the whole process was
      // suspended (system sleep, App Nap, a stopped process). The silence says
      // nothing about the main thread; start counting again from now. Never
      // under 2 s: a fast check interval must not read a busy machine's late
      // tick as a sleep.
      if (tickGap > Math.max(config.checkIntervalMs * 4, 2_000)) {
        // A stall already reported stays open, so the next heartbeat still
        // ends its record.
        lastHeartbeatAt = now;
        return null;
      }
      const silence = now - lastHeartbeatAt;
      if (silence < config.thresholdMs) {
        if (!stallMs || stalled || silence < stallMs) return null;
        stalled = true;
        return { kind: "stalled", startedAt: lastHeartbeatAt, unresponsiveMs: silence };
      }
      frozen = true;
      return { kind: "detected", startedAt: lastHeartbeatAt, unresponsiveMs: silence };
    },
  };
}
