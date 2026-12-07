// Measures how late the main event loop runs its callbacks, one window a
// minute. Shorter stalls than the
// freeze watchdog notices still make the app feel sticky: IPC replies,
// terminal output and agent tool calls all queue behind them.
//
// What reaches main.log stays small: a line for any window with a stall of a
// second or more, a line for a window over 250 ms at most every 10 minutes,
// and one summary an hour. The last hour of windows is kept in memory for
// the diagnostics export.
//
// A 50 ms timer records the time since its last tick, so its interval is a
// wake-up rate of the main thread: 50 ms keeps it to 20 a second, and a delay
// is still known to within 50 ms, plenty for stalls of 250 ms and more. It
// keeps its last tick across windows: perf_hooks' monitorEventLoopDelay
// forgets it on every reset(), so a stall that crossed a window boundary
// showed in neither window. It samples whether or not a Codara window has
// focus: on Wayland the compositor keeps sending events to an unfocused
// window, and a main thread that stops reading them for well under a second
// can lose the display connection and the app with it (issue 331). Windows
// without focus still log their stalls and notable delays, but do not count
// toward the hourly summary (setEventLoopProbeFocused), so a quiet minute in
// the background writes nothing, as before. eventLoopProbeNow() reads the
// window in progress, for a quit line written before the window ends.
//
// Time asleep is not a stall either. The sampler reads performance.now(),
// libuv's uv_hrtime, so a wall-clock change does not move it. But that clock
// only stops during a system sleep on Linux (CLOCK_MONOTONIC); on macOS it is
// mach_continuous_time and on Windows QueryPerformanceCounter, and both keep
// counting through a sleep. So sampling pauses between powerMonitor's
// 'suspend' and 'resume', and a single gap over SLEEP_CEILING_MS, which only
// a sleep whose 'suspend' never arrived produces, is dropped.
//
//   CODARA_EVENT_LOOP_WINDOW_MS=60000   window length (tests use less)
//   CODARA_EVENT_LOOP_PROBE=0           no probe

import { createHistogram, performance } from "node:perf_hooks";
import type { EventLoopWindow } from "@shared/diagnostics";
import { formatDuration } from "@shared/diagnostics";

const RESOLUTION_MS = 50;
const STALL_MS = 1_000;
const NOTABLE_MS = 250;
const NOTABLE_QUIET_MS = 10 * 60 * 1000;
const KEPT_WINDOWS = 60;
// Longer than a whole default window, and 12 times the freeze watchdog's 5 s
// threshold, so a real stall this long is a freeze it already records with a
// stack; a gap past it is a sleep the 'suspend' event missed.
const SLEEP_CEILING_MS = 60_000;

/** Electron's powerMonitor, or a stand-in for tests. */
export interface PowerEvents {
  on(event: "suspend" | "resume", listener: () => void): unknown;
  off(event: "suspend" | "resume", listener: () => void): unknown;
}

export interface DelayHistogram {
  percentile(p: number): number;
  readonly max: number;
  readonly count?: number;
}

/** The histogram counts the sampling interval itself; only the delay beyond it matters. */
export function summarizeEventLoopWindow(
  histogram: DelayHistogram,
  windowMs: number,
  now: number,
  resolutionMs = RESOLUTION_MS,
): EventLoopWindow {
  const delay = (ns: number): number =>
    Number.isFinite(ns) ? Math.round(Math.max(0, ns / 1e6 - resolutionMs) * 10) / 10 : 0;
  return {
    t: now,
    windowMs,
    p50Ms: delay(histogram.percentile(50)),
    p99Ms: delay(histogram.percentile(99)),
    maxMs: delay(histogram.max),
  };
}

const ms = (value: number): string => (value >= 1000 ? formatDuration(value) : `${value} ms`);

export interface EventLoopLogState {
  lastNotableAt: number | null;
  windowsSinceSummary: number;
  worstP99Ms: number;
  worstMaxMs: number;
}

export function createEventLoopLogState(): EventLoopLogState {
  return { lastNotableAt: null, windowsSinceSummary: 0, worstP99Ms: 0, worstMaxMs: 0 };
}

/**
 * The main.log lines one window produces (usually none). Updates `state`.
 * Only windows in which a Codara window had focus count toward the summary.
 */
export function eventLoopLogLines(
  window: EventLoopWindow,
  state: EventLoopLogState,
  summaryEveryWindows: number,
  focused = true,
): string[] {
  const lines: string[] = [];
  const span = formatDuration(window.windowMs);
  const shape = `p50 ${ms(window.p50Ms)}, p99 ${ms(window.p99Ms)}, max ${ms(window.maxMs)}`;
  if (window.maxMs >= STALL_MS) {
    lines.push(`main event loop stalled for up to ${ms(window.maxMs)} in the last ${span} (${shape})`);
    state.lastNotableAt = window.t;
  } else if (
    window.maxMs >= NOTABLE_MS &&
    (state.lastNotableAt === null || window.t - state.lastNotableAt >= NOTABLE_QUIET_MS)
  ) {
    lines.push(`main event loop delay in the last ${span}: ${shape}`);
    state.lastNotableAt = window.t;
  }
  if (!focused) return lines;
  state.windowsSinceSummary += 1;
  state.worstP99Ms = Math.max(state.worstP99Ms, window.p99Ms);
  state.worstMaxMs = Math.max(state.worstMaxMs, window.maxMs);
  if (state.windowsSinceSummary >= summaryEveryWindows) {
    const total = formatDuration(window.windowMs * state.windowsSinceSummary);
    lines.push(`main event loop over the last ${total}: worst p99 ${ms(state.worstP99Ms)}, worst max ${ms(state.worstMaxMs)}`);
    state.windowsSinceSummary = 0;
    state.worstP99Ms = 0;
    state.worstMaxMs = 0;
  }
  return lines;
}

/** The window in progress: its delays so far, and the time since the sampler last ran. */
export interface EventLoopNow {
  elapsedMs: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Well over 50 ms: the main thread was blocked until just now. */
  sinceSampleMs: number;
  /** False between powerMonitor's 'suspend' and 'resume'. */
  sampling: boolean;
}

/** What the main thread did in the seconds before now, for a main.log line. */
export function describeMainThreadNow(probe: EventLoopNow | null, sinceHeartbeatMs: number | null): string {
  const loop = probe
    ? `event loop over the last ${ms(probe.elapsedMs)}: p50 ${ms(probe.p50Ms)}, p99 ${ms(probe.p99Ms)}, max ${ms(probe.maxMs)}, last sample ${ms(probe.sinceSampleMs)} ago${probe.sampling ? "" : " (paused for a system sleep)"}`
    : "event loop probe off";
  const beat = sinceHeartbeatMs === null ? "no watchdog heartbeat" : `last watchdog heartbeat ${ms(sinceHeartbeatMs)} ago`;
  return `${loop}; ${beat}`;
}

const windows: EventLoopWindow[] = [];
let timer: NodeJS.Timeout | null = null;
let stopSampling: (() => void) | null = null;
let setFocused: ((focused: boolean) => void) | null = null;
let setHidden: ((hidden: boolean) => void) | null = null;
let readNow: (() => EventLoopNow) | null = null;

export function recentEventLoopWindows(): EventLoopWindow[] {
  return windows.slice();
}

export function eventLoopProbeRunning(): boolean {
  return timer !== null;
}

export function startEventLoopProbe(
  log: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  power?: PowerEvents,
): boolean {
  if (timer || env.CODARA_EVENT_LOOP_PROBE?.trim() === "0") return timer !== null;
  const parsed = Number(env.CODARA_EVENT_LOOP_WINDOW_MS);
  const underTest = Number.isFinite(parsed) && parsed >= 100;
  const windowMs = underTest ? Math.round(parsed) : 60_000;
  const summaryEvery = Math.max(1, Math.round((60 * 60 * 1000) / windowMs));
  let histogram: ReturnType<typeof createHistogram>;
  try {
    histogram = createHistogram();
  } catch {
    return false;
  }
  // Recorded in nanoseconds, the unit summarizeEventLoopWindow reads.
  let lastTick = performance.now();
  let sampler: NodeJS.Timeout | null = null;
  const startSampler = (): void => {
    lastTick = performance.now();
    sampler = setInterval(() => {
      const now = performance.now();
      const gapMs = now - lastTick;
      lastTick = now;
      if (gapMs > SLEEP_CEILING_MS) return;
      histogram.record(Math.max(1, Math.round(gapMs * 1e6)));
    }, RESOLUTION_MS);
    sampler.unref();
  };
  const stopSampler = (): void => {
    if (sampler) clearInterval(sampler);
    sampler = null;
  };
  startSampler();
  let sampling = true;
  let focused = true;
  let hidden = false;
  let suspended = false;
  // Whether the histogram sampled at all in the current window.
  let sampledInWindow = true;
  let focusedInWindow = true;
  let windowStartedAt = performance.now();
  const update = (): void => {
    // Pause the 50 ms sampler while the window is hidden/minimized (unless a
    // short test window is active) so idle backgrounded apps stop waking 20x/s.
    const active = !suspended && (underTest || !hidden);
    if (active === sampling) return;
    sampling = active;
    if (active) {
      sampledInWindow = true;
      // A fresh start, so the time away is not measured as a stall.
      startSampler();
    } else {
      stopSampler();
    }
  };
  setFocused = (value) => {
    focused = value;
    focusedInWindow ||= value;
  };
  setHidden = (value) => {
    hidden = value;
    update();
  };
  readNow = () => {
    const elapsedMs = Math.round(performance.now() - windowStartedAt);
    return { ...summarizeEventLoopWindow(histogram, elapsedMs, Date.now()), elapsedMs, sinceSampleMs: Math.round(performance.now() - lastTick), sampling };
  };
  const onSuspend = (): void => {
    suspended = true;
    update();
  };
  const onResume = (): void => {
    suspended = false;
    update();
  };
  power?.on("suspend", onSuspend);
  power?.on("resume", onResume);
  stopSampling = () => {
    stopSampler();
    power?.off("suspend", onSuspend);
    power?.off("resume", onResume);
  };
  const state = createEventLoopLogState();
  timer = setInterval(() => {
    const sampled = sampledInWindow;
    const hadFocus = focusedInWindow;
    sampledInWindow = sampling;
    focusedInWindow = focused;
    windowStartedAt = performance.now();
    const window = summarizeEventLoopWindow(histogram, windowMs, Date.now());
    histogram.reset();
    // A window spent wholly asleep measured nothing; an all-zero entry would
    // read as a perfectly smooth minute.
    if (!sampled) return;
    windows.push(window);
    if (windows.length > KEPT_WINDOWS) windows.splice(0, windows.length - KEPT_WINDOWS);
    for (const line of eventLoopLogLines(window, state, summaryEvery, hadFocus)) log(line);
  }, windowMs);
  timer.unref();
  return true;
}

/** diagnostics index.ts reports whether a Codara window has focus; sampling goes on while visible. */
export function setEventLoopProbeFocused(focused: boolean): void {
  setFocused?.(focused);
}

/** Pauses the 50 ms sampler while the window is hidden or minimized. */
export function setEventLoopProbeHidden(hidden: boolean): void {
  setHidden?.(hidden);
}

/** The window in progress, or null when the probe is not running. */
export function eventLoopProbeNow(): EventLoopNow | null {
  try {
    return readNow?.() ?? null;
  } catch {
    return null;
  }
}

export function stopEventLoopProbe(): void {
  if (timer) clearInterval(timer);
  timer = null;
  stopSampling?.();
  stopSampling = null;
  setFocused = null;
  setHidden = null;
  readNow = null;
}
