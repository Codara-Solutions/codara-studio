// The browser pane's one line about drawing without the graphics card. On
// native Wayland Codara draws on the CPU unless the person turns the graphics
// card on (shared/gpu-drawing.ts), and a heavy page, an animated canvas or a
// blur, then runs at a third of its frame rate with nothing saying why.
//
// Main samples the CPU of the page's own process while its tab is on screen
// (src/main/browser/cpu-drawing-hint.ts) and asks this module whether to show
// the line. Pure, so every case is a unit test (scripts/test-browser-cpu-hint.cjs).

import type { GpuDrawingStatus } from "./gpu-drawing";

/** One reading every this many ms, and only while a browser tab is on screen. */
export const CPU_HINT_SAMPLE_MS = 2_500;
/** A page process above this share of one core is busy, not idle or scrolling. */
export const CPU_HINT_HEAVY_PERCENT = 50;
/** Readings in a row above the line: about ten seconds, so a load or a scroll never counts. */
export const CPU_HINT_HEAVY_SAMPLES = 4;

/** The Settings row the line's button opens (its title is its anchor). */
export const GPU_DRAWING_SETTING_TITLE = "Draw with the graphics card (hardware acceleration)";

export interface CpuHintGate {
  /** What this run does about the graphics card; null before main decided. */
  status: Pick<GpuDrawingStatus, "availability" | "activeNow" | "envOverride" | "turnedOff"> | null;
  /** The waylandHardwareAcceleration preference now: on means it waits for a restart. */
  preference: boolean;
  /** The person closed the line once; it never comes back. */
  dismissed: boolean;
  /** Already shown in this run of the app. */
  shownThisRun: boolean;
}

/**
 * Whether the line could ever show in this run, so main samples nothing
 * otherwise. Only where Codara itself chose the CPU: not where the graphics
 * card is used (macOS, Windows, X11, or the switch on), not when the
 * environment variable decides, and not after Codara turned the switch off
 * because the graphics driver crashed (Settings already says why).
 */
export function cpuHintPossible(gate: CpuHintGate): boolean {
  const status = gate.status;
  if (!status || status.availability !== "opt-in") return false;
  if (status.activeNow || status.envOverride || status.turnedOff) return false;
  return !gate.preference && !gate.dismissed && !gate.shownThisRun;
}

/**
 * `samples`: the page process's CPU in percent of one core, one per
 * CPU_HINT_SAMPLE_MS while its tab stayed on screen, oldest first.
 */
export function shouldShowCpuHint(gate: CpuHintGate, samples: readonly number[]): boolean {
  if (!cpuHintPossible(gate)) return false;
  if (samples.length < CPU_HINT_HEAVY_SAMPLES) return false;
  return samples.slice(-CPU_HINT_HEAVY_SAMPLES).every((percent) => percent >= CPU_HINT_HEAVY_PERCENT);
}

/**
 * Electron's `percentCPUUsage` is a share of all the cores together (a page
 * keeping one core of 24 busy reads about 4.2); the line is drawn on one core.
 */
export function oneCorePercent(allCoresPercent: number, cores: number): number {
  return allCoresPercent * Math.max(1, Math.floor(cores) || 1);
}

/** A tab's readings with one more, keeping only what the decision reads. */
export function withCpuSample(samples: readonly number[], percent: number): number[] {
  const value = Number.isFinite(percent) && percent > 0 ? percent : 0;
  return [...samples, value].slice(-CPU_HINT_HEAVY_SAMPLES);
}
