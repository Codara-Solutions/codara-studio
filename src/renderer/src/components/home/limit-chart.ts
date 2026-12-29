import type { LimitWeekSeries } from "@shared/home-data";

// Where a week of one limit falls on a chart: percent left per column, or null
// where nothing was read. Nothing is said about the time after the last reading.

/** A reading holds this long for the chart: then the line stops. */
export const HOLD_MS = 40 * 60_000;

export function weekColumns(series: LimitWeekSeries | undefined, fromMs: number, toMs: number, columns: number): (number | null)[] {
  const out: (number | null)[] = Array.from({ length: Math.max(0, columns) }, () => null);
  if (!series || toMs <= fromMs || columns < 1) return out;
  const width = (toMs - fromMs) / columns;
  series.lines.forEach((line, index) => {
    const last = line[line.length - 1];
    if (!last) return;
    const nextStart = series.lines[index + 1]?.[0]?.[0] ?? toMs;
    const end = Math.min(last[0] + HOLD_MS, nextStart, toMs);
    let at = 0;
    const first = Math.max(0, Math.floor((line[0][0] - fromMs) / width));
    for (let x = first; x < columns; x += 1) {
      const right = fromMs + (x + 1) * width;
      if (right - width >= end) break;
      while (at + 1 < line.length && line[at + 1][0] < right) at += 1;
      out[x] = line[at][1];
    }
  });
  return out;
}

const plain = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The recorded week of a limit shown now. Antigravity's live ids end in their place in the list. */
export function seriesFor(series: readonly LimitWeekSeries[], provider: string, windowId: string): LimitWeekSeries | undefined {
  const wanted = plain(provider === "antigravity" ? windowId.replace(/-\d+$/, "") : windowId);
  return series.find((entry) => entry.provider === provider && plain(entry.windowId) === wanted);
}

/** Midnights in the range, as shares of it. */
export function dayMarks(fromMs: number, toMs: number): { at: number; label: string }[] {
  const marks: { at: number; label: string }[] = [];
  const day = new Date(fromMs);
  day.setHours(24, 0, 0, 0);
  while (day.getTime() < toMs) {
    marks.push({ at: (day.getTime() - fromMs) / (toMs - fromMs), label: day.toLocaleDateString("en-US", { weekday: "short" }) });
    day.setDate(day.getDate() + 1);
  }
  return marks;
}
