// One day of usage, hour by hour. Filesystem-free and clock-free like
// usage-analytics.ts, so the scan worker, the renderer and the test harness
// share one implementation.
//
// An hour here is an hour the wall clock showed, not 60 minutes counted from
// midnight: a day in which the clocks change has 23 or 25 of them, and the
// repeated hour gets two slots.

import {
  EMPTY_USAGE_TOTALS,
  addUsageTotals,
  priceUsageRecord,
  type UsagePriceLookup,
  type UsageProviderKind,
  type UsageRecord,
  type UsageSummary,
  type UsageTokenTotals,
} from "./usage-analytics";
import type { LimitDay } from "./limit-day";

export interface DaySlot {
  startMs: number;
  endMs: number;
  /** The hour the clock showed, 0 to 23. */
  hour: number;
  /** The second time this hour came round, after the clocks went back. */
  repeat: boolean;
}

/** One agent's usage in one hour. */
export interface UsageHourCell {
  /** Index into `slots`. */
  slot: number;
  provider: UsageProviderKind;
  totals: UsageTokenTotals;
  costUsd: number;
  hasUnpriced: boolean;
}

export interface UsageDayInput {
  day: string;
  /** IANA zone the day and its hours are resolved in. */
  timeZone: string;
}

/** A usage summary of one day, plus its hours and how the limits moved. */
export interface UsageDaySummary extends UsageSummary {
  day: string;
  slots: DaySlot[];
  hours: UsageHourCell[];
  /** Sessions active that day; `recentSessions` holds the latest of them. */
  sessionCount: number;
  /** Tokens Studio's own Cora runs used that day. Not in any other figure. */
  studioTokens: number;
  limits: LimitDay;
}

export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const STEP_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;

function zonedFormat(timeZone: string): Intl.DateTimeFormat {
  const options: Intl.DateTimeFormatOptions = {
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  };
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone });
  } catch {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
  }
}

/**
 * The hours of `day` as the clock in `timeZone` showed them, in order.
 *
 * Found by walking the day in quarter hours, the finest step any zone's offset
 * uses: no arithmetic on offsets, so a change at midnight or by half an hour
 * needs no special case.
 */
export function daySlots(day: string, timeZone: string): DaySlot[] {
  const utcMidnight = DAY_PATTERN.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(utcMidnight)) return [];
  const format = zonedFormat(timeZone);
  const slots: DaySlot[] = [];
  const seen = new Set<number>();
  let offset = Number.NaN;
  // Zones run from UTC-12 to UTC+14, and a day can last 25 hours.
  for (let at = utcMidnight - 15 * HOUR_MS; at < utcMidnight + 39 * HOUR_MS; at += STEP_MS) {
    const parts: Record<string, string> = {};
    for (const part of format.formatToParts(at)) parts[part.type] = part.value;
    if (`${parts.year}-${parts.month}-${parts.day}` !== day) continue;
    const hour = Number(parts.hour);
    const nextOffset = utcMidnight + hour * HOUR_MS + Number(parts.minute) * 60_000 - at;
    const last = slots[slots.length - 1];
    if (last && last.hour === hour && nextOffset === offset) {
      last.endMs = at + STEP_MS;
      continue;
    }
    offset = nextOffset;
    slots.push({ startMs: at, endMs: at + STEP_MS, hour, repeat: seen.has(hour) });
    seen.add(hour);
  }
  return slots;
}

/** The slot holding `ms`, or -1 outside the day. */
export function slotAt(slots: readonly DaySlot[], ms: number): number {
  if (slots.length === 0 || ms < slots[0].startMs || ms >= slots[slots.length - 1].endMs) return -1;
  let low = 0;
  let high = slots.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (slots[middle].startMs <= ms) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** `day` moved by whole calendar days. */
export function shiftDay(day: string, by: number): string {
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(at) ? day : new Date(at + by * 24 * HOUR_MS).toISOString().slice(0, 10);
}

/** Subscription whose limits a record's tokens count against, or null. */
export type LimitProvider = "anthropic" | "openai-codex" | "xai" | "antigravity";

/**
 * Pi and Oh My Pi can run any provider's models, so those go by model name. An
 * API key instead of the subscription looks the same here; counting it only
 * makes the page slower to say "used elsewhere".
 */
export function limitProviderOf(provider: UsageProviderKind, model: string): LimitProvider | null {
  if (provider === "claude") return "anthropic";
  if (provider === "codex") return "openai-codex";
  if (provider === "grok") return "xai";
  if (provider === "antigravity") return "antigravity";
  const name = model.toLowerCase();
  if (name.includes("claude") || name.startsWith("anthropic/")) return "anthropic";
  if (/(^|\/)(gpt|o\d|codex)/.test(name) || name.startsWith("openai")) return "openai-codex";
  if (name.includes("grok")) return "xai";
  return null;
}

/** Folds one day's records, already de-duplicated, into (hour, agent) cells. */
export class UsageHourAggregator {
  private readonly cells = new Map<string, UsageHourCell>();

  constructor(
    private readonly slots: readonly DaySlot[],
    private readonly lookup: UsagePriceLookup,
  ) {}

  add(record: UsageRecord): void {
    const slot = slotAt(this.slots, record.timestampMs);
    if (slot < 0) return;
    const key = `${slot}\n${record.provider}`;
    let cell = this.cells.get(key);
    if (cell === undefined) {
      cell = { slot, provider: record.provider, totals: EMPTY_USAGE_TOTALS, costUsd: 0, hasUnpriced: false };
      this.cells.set(key, cell);
    }
    const priced = priceUsageRecord(this.lookup, record.provider, record.model, record.totals, record.reportedCostUsd);
    cell.totals = addUsageTotals(cell.totals, record.totals);
    cell.costUsd += priced.costUsd;
    if (priced.costSource === "unpriced") cell.hasUnpriced = true;
  }

  finish(): UsageHourCell[] {
    return [...this.cells.values()].sort((a, b) => a.slot - b.slot || a.provider.localeCompare(b.provider));
  }
}
