// What the day view says about a day, kept apart from the drawing so every
// sentence and number is unit tested (scripts/test-usage-day-view.cjs).

import { familyForSubscription } from "@shared/agent-families";
import type { LimitDay, LimitSeries } from "@shared/limit-day";
import { totalTokens, type UsageProviderKind, type UsageTokenTotals } from "@shared/usage-analytics";
import { slotAt, type DaySlot, type LimitProvider, type UsageDaySummary, type UsageHourCell } from "@shared/usage-day";
import { formatDayShort } from "./usage-format";

export function limitProviderName(provider: LimitProvider): string {
  return provider === "antigravity" ? "Antigravity" : familyForSubscription(provider).displayName;
}

/** "5-hour" and "weekly" are how the plans name them. */
export function limitWindowName(label: string): string {
  return label === "7-day" ? "weekly" : label;
}

/* Hours */

export interface HourRow {
  slot: DaySlot;
  tokens: number;
  costUsd: number;
  hasUnpriced: boolean;
  totals: UsageTokenTotals;
  byProvider: Map<UsageProviderKind, UsageHourCell>;
}

export function buildHourRows(slots: readonly DaySlot[], hours: readonly UsageHourCell[]): HourRow[] {
  const rows = slots.map((slot): HourRow => ({
    slot,
    tokens: 0,
    costUsd: 0,
    hasUnpriced: false,
    totals: { uncachedInputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    byProvider: new Map(),
  }));
  for (const cell of hours) {
    const row = rows[cell.slot];
    if (row === undefined) continue;
    row.byProvider.set(cell.provider, cell);
    row.tokens += totalTokens(cell.totals);
    row.costUsd += cell.costUsd;
    row.hasUnpriced ||= cell.hasUnpriced;
    for (const key of Object.keys(row.totals) as (keyof UsageTokenTotals)[]) row.totals[key] += cell.totals[key];
  }
  return rows;
}

export function busiestHour(rows: readonly HourRow[]): HourRow | null {
  return rows.reduce<HourRow | null>((best, row) => (row.tokens > (best?.tokens ?? 0) ? row : best), null);
}

/** "3 PM", or "15" where the clock runs to 24. */
export function hourLabel(slot: DaySlot): string {
  return new Date(slot.startMs).toLocaleTimeString(undefined, { hour: "numeric" });
}

export function clockLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function hourRangeLabel(slot: DaySlot): string {
  return `${clockLabel(slot.startMs)} to ${clockLabel(slot.endMs)}${slot.repeat ? " (second time)" : ""}`;
}

/** `Sunday, December 27`, with the year when it is not this one. */
export function formatDayLong(day: string, now: Date): string {
  const at = new Date(`${day}T12:00:00`);
  if (Number.isNaN(at.getTime())) return day;
  return at.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/* Limits */

export interface LimitGroup {
  provider: LimitProvider;
  /** One entry per account with readings, the one in use first. */
  accounts: { account: string | null; key: string; series: LimitSeries[] }[];
}

const WINDOW_MINUTES: Record<string, number> = { minute: 1, hour: 60, day: 1440 };

function windowMinutes(label: string): number {
  const [, amount, unit] = /^(\d+)-(minute|hour|day)$/.exec(label) ?? [];
  return amount && unit ? Number(amount) * WINDOW_MINUTES[unit] : Number.MAX_SAFE_INTEGER;
}

/** Every window the plan has, shortest first, whatever lengths those are. Two
 * of one length read the same on screen, so the one that moved more stays. */
function plottable(series: readonly LimitSeries[]): LimitSeries[] {
  return series
    .filter((entry, index) => series.findIndex((other) => other.label === entry.label) === index)
    .sort((a, b) => windowMinutes(a.label) - windowMinutes(b.label));
}

export function groupLimits(limits: LimitDay): LimitGroup[] {
  const groups = new Map<LimitProvider, Map<string, LimitSeries[]>>();
  for (const series of limits.series) {
    const accounts = groups.get(series.provider) ?? new Map<string, LimitSeries[]>();
    groups.set(series.provider, accounts);
    // Log readings name no account, so each strand of them stands alone.
    const key = series.account ?? series.windowId.replace(/^log-.*-/, "log-");
    accounts.set(key, [...(accounts.get(key) ?? []), series]);
  }
  return [...groups].map(([provider, accounts]) => ({
    provider,
    accounts: [...accounts].map(([key, series]) => ({ account: series[0].account, key, series: plottable(series) })),
  }));
}

export interface RiseCell {
  fromSlot: number;
  toSlot: number;
  points: number;
  elsewhere: number;
  unclear: number;
}

/** Rises per hour. One seen only after hours without readings covers them all,
 * and takes in whatever else those hours hold. */
export function riseCells(series: LimitSeries): RiseCell[] {
  const cells: RiseCell[] = [];
  for (const rise of series.rises) {
    const last = cells[cells.length - 1];
    const cell = last && rise.fromSlot <= last.toSlot ? last
      : { fromSlot: rise.fromSlot, toSlot: rise.toSlot, points: 0, elsewhere: 0, unclear: 0 };
    if (cell !== last) cells.push(cell);
    cell.toSlot = Math.max(cell.toSlot, rise.toSlot);
    cell.points += rise.points;
    if (rise.cause === "elsewhere") cell.elsewhere += rise.points;
    if (rise.cause === "unclear") cell.unclear += rise.points;
  }
  return cells;
}

/** Whole points, never rounding a real rise to nothing. */
export function pointsText(points: number): string {
  if (points <= 0) return "0";
  return points < 0.5 ? "<1" : String(Math.round(points));
}

export function pointsPhrase(points: number): string {
  const text = pointsText(points);
  return `${text} ${text === "1" || text === "<1" ? "point" : "points"}`;
}

/** What is known about who caused a rise, in a few words. */
export function riseCause(cell: RiseCell): string {
  if (cell.elsewhere > 0) {
    return Math.round(cell.elsewhere) >= Math.round(cell.points)
      ? "Used elsewhere"
      : `${pointsText(cell.elsewhere)} used elsewhere, the rest may include other devices`;
  }
  if (cell.unclear >= cell.points) return "Too small or too old to tell where";
  return "This computer, and maybe other devices";
}

function limitSentence(series: LimitSeries, incomplete: boolean): string {
  const who = limitProviderName(series.provider);
  const name = `${who}’s ${limitWindowName(series.label)} limit`;
  if (series.risePoints <= 0) return `${name} did not rise.`;
  // Over 100 points needs its reason: the limit started over in between.
  const again = series.risePoints > 100 && series.resets.length > 0
    ? ` in all, starting over ${series.resets.length === 1 ? "once" : `${series.resets.length} times`}` : "";
  const rose = `${name} rose ${pointsPhrase(series.risePoints)}${again}`;
  const elsewhere = `while no agent used ${who} on this computer`;
  if (incomplete) return `${rose}. Sessions this old may be deleted here, so use elsewhere can’t be told.`;
  if (series.elsewherePoints > 0) {
    return Math.round(series.elsewherePoints) >= Math.round(series.risePoints)
      ? `${rose}, all ${elsewhere}.`
      : `${rose}. ${pointsText(series.elsewherePoints)} of them ${elsewhere}.`;
  }
  if (series.unclearPoints > 0) return `${rose}.`;
  return `${rose} while ${who} was also in use on this computer.`;
}

/** What moved, a line per plan: each plan's shortest window that was read. */
export function daySentence(detail: UsageDaySummary, chosen: readonly LimitSeries[][]): string {
  const lines = chosen.flatMap((series) =>
    series.length > 0 ? [limitSentence(series[0], detail.limits.incomplete.includes(series[0].provider))] : []);
  // What moved comes first; plans that stood still add nothing beside it.
  const moved = lines.filter((line) => !line.endsWith("did not rise."));
  return (moved.length > 0 ? moved : lines.slice(0, 1)).join("\n");
}

/** Why a day shows no limits, or null when it shows some. */
export function noLimitsText(detail: UsageDaySummary): string | null {
  if (detail.limits.series.length > 0) return null;
  const since = detail.limits.historySince;
  const end = detail.slots[detail.slots.length - 1]?.endMs ?? 0;
  if (since === null) return "Limit history starts when this version first reads your limits. There is none yet.";
  if (since >= end) {
    const at = new Date(since);
    const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
    return `Limit history starts on ${formatDayShort(day, true)}, when Studio first kept it. This day is earlier.`;
  }
  return "Studio read no limits on this day.";
}

/** The level a window stood at in an hour: its last reading there. */
export function levelIn(series: LimitSeries, slots: readonly DaySlot[], slot: number): number | null {
  let level: number | null = null;
  for (const line of series.lines) {
    for (const point of line) if (slotAt(slots, point.t) === slot) level = point.used;
  }
  return level;
}
