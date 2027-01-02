import { LIMIT_GAP_MS, resetBetween, type LimitReading } from "../../shared/limit-day";
import type { LimitWeek, LimitWeekSeries } from "../../shared/home-data";

// The recorded limits of the past week, for the home page. Only what was
// read: no line is drawn past the last reading or across a gap.

export const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * The account each provider starts agents with, its windows only. Accounts
 * are never joined into one line: two people's limits are two limits.
 */
export function buildLimitWeek(readings: readonly LimitReading[], fromMs: number, toMs: number): LimitWeek {
  const inUse = new Map<string, LimitReading>();
  for (const reading of readings) {
    const known = inUse.get(reading.provider);
    if (!known || Number(reading.active) - Number(known.active) > 0 ||
      reading.active === known.active && reading.t >= known.t) inUse.set(reading.provider, reading);
  }
  const groups = new Map<string, LimitReading[]>();
  for (const reading of [...readings].sort((a, b) => a.t - b.t)) {
    if (reading.t < fromMs || reading.t > toMs || inUse.get(reading.provider)?.account !== reading.account) continue;
    const key = `${reading.provider}\n${reading.windowId}`;
    const group = groups.get(key);
    if (group) group.push(reading);
    else groups.set(key, [reading]);
  }
  return { fromMs, toMs, series: [...groups.values()].map(series) };
}

function series(readings: LimitReading[]): LimitWeekSeries {
  const lines: LimitWeekSeries["lines"] = [];
  const resets: number[] = [];
  let previous: LimitReading | null = null;
  for (const reading of readings) {
    const left = Math.max(0, Math.min(100, 100 - reading.used));
    const reset = previous ? resetBetween(previous, reading) : null;
    // A window nobody used can end without anything coming back.
    if (reset !== null && previous!.used > 0) resets.push(reset);
    const line = lines[lines.length - 1];
    if (!line || reset !== null || reading.t - previous!.t > LIMIT_GAP_MS) lines.push([[reading.t, left]]);
    // A flat stretch needs its two ends only.
    else if (line.length > 1 && line[line.length - 1][1] === left && line[line.length - 2][1] === left) line[line.length - 1][0] = reading.t;
    else line.push([reading.t, left]);
    previous = reading;
  }
  const last = readings[readings.length - 1];
  return { provider: last.provider, windowId: last.windowId, label: last.label, lines, resets };
}
