// One day of the Usage page, read on the usage scan worker: the same scan and
// memo as the other ranges (usage-scan.ts), folded by hour, plus what the
// limits need: the minutes in which this computer used each provider, and the
// limit readings Codex writes into its own session logs.
//
// The memo holds every record with its time, so an hour costs no new parse and
// no change to the memo's format. Codex's readings are not in it; only the
// files with activity around the day are read for them.

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { basename } from "node:path";
import { lookupUsagePrice } from "./model-prices";
import {
  scanCoverageStartMs,
  scanUsage,
  type TranscriptFile,
  type UsageScanRoot,
} from "./usage-scan";
import type { CodexLogReading } from "@shared/limit-day";
import { totalTokens, type UsageSummary } from "@shared/usage-analytics";
import {
  UsageHourAggregator,
  daySlots,
  limitProviderOf,
  slotAt,
  type DaySlot,
  type LimitProvider,
  type UsageDayInput,
  type UsageHourCell,
} from "@shared/usage-day";

/** A day rarely has more; the page says how many there were. */
export const DAY_SESSION_LIMIT = 200;
const LOG_MEMO_FILES = 400;

export interface UsageDayRequest {
  /** The page's roots, plus Studio's own runs marked `observeOnly`. */
  roots: UsageScanRoot[];
  cachePath: string;
  input: UsageDayInput;
}

export interface UsageDayScan {
  summary: UsageSummary;
  slots: DaySlot[];
  hours: UsageHourCell[];
  sessionCount: number;
  studioTokens: number;
  /** Minutes with tokens of each provider, from `activitySinceMs` on. */
  activeMinutes: Partial<Record<LimitProvider, Set<number>>>;
  activitySinceMs: number;
  codexReadings: CodexLogReading[];
}

function windowLabel(minutes: number): string {
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}-day`;
  if (minutes >= 60) return `${Math.round(minutes / 60)}-hour`;
  return `${Math.round(minutes)}-minute`;
}

/** The plan's limits on one `token_count` line. Other limits (one model's
 * own) carry another id and are left out. */
export function parseCodexLimits(line: string): CodexLogReading[] {
  if (!line.includes('"rate_limits"')) return [];
  let record: { timestamp?: unknown; payload?: { rate_limits?: Record<string, unknown> | null } | null };
  try {
    record = JSON.parse(line) as typeof record;
  } catch {
    return [];
  }
  const t = Date.parse(String(record?.timestamp ?? ""));
  const limits = record?.payload?.rate_limits;
  if (Number.isNaN(t) || !limits || typeof limits !== "object") return [];
  if (typeof limits.limit_id === "string" && limits.limit_id !== "codex") return [];
  const readings: CodexLogReading[] = [];
  for (const key of ["primary", "secondary"]) {
    const window = limits[key] as Record<string, unknown> | null | undefined;
    if (!window || typeof window !== "object") continue;
    const { used_percent: used, window_minutes: minutes, resets_at: resets } = window;
    if (typeof used !== "number" || typeof minutes !== "number" || typeof resets !== "number") continue;
    if (!(used >= 0 && used <= 100) || !(minutes > 0) || !(resets > 0)) continue;
    const resetsAt = resets * 1000;
    // Already over, or further away than the window is long: not a reading.
    if (resetsAt <= t || resetsAt > t + minutes * 60_000 + 60 * 60_000) continue;
    readings.push({ t, label: windowLabel(minutes), used, resetsAt });
  }
  return readings;
}

const logMemo = new Map<string, { size: number; mtimeMs: number; readings: CodexLogReading[] }>();

async function codexFileReadings(file: TranscriptFile): Promise<CodexLogReading[]> {
  const known = logMemo.get(file.path);
  if (known && known.size === file.size && known.mtimeMs === file.mtimeMs) return known.readings;
  const readings: CodexLogReading[] = [];
  const latest = new Map<string, CodexLogReading>();
  const stream = createReadStream(file.path, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      for (const reading of parseCodexLimits(line)) {
        // Every event of a turn repeats the last reading: keep the changes,
        // and enough repeats to tell a flat line from silence.
        const last = latest.get(reading.label);
        if (last && last.used === reading.used && last.resetsAt === reading.resetsAt && reading.t - last.t < 10 * 60_000) continue;
        latest.set(reading.label, reading);
        readings.push(reading);
      }
    }
  } catch {
    return readings;
  } finally {
    stream.destroy();
  }
  logMemo.delete(file.path);
  logMemo.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, readings });
  if (logMemo.size > LOG_MEMO_FILES) logMemo.delete(logMemo.keys().next().value!);
  return readings;
}

export async function scanUsageDay({ roots, cachePath, input }: UsageDayRequest): Promise<UsageDayScan> {
  const { day, timeZone } = input;
  const slots = daySlots(day, timeZone);
  if (slots.length === 0) throw new Error("The usage day must be formatted YYYY-MM-DD.");
  const activitySinceMs = scanCoverageStartMs(day);
  const endMs = slots[slots.length - 1].endMs;
  const hours = new UsageHourAggregator(slots, lookupUsagePrice);
  const activeMinutes: UsageDayScan["activeMinutes"] = {};
  const codexFiles = new Map<string, TranscriptFile>();
  const sessions = new Set<string>();
  const inRange = (t: number) => t >= activitySinceMs && t < endMs + 60 * 60_000;
  let studioTokens = 0;

  const summary = await scanUsage(
    { roots, cachePath, input: { sinceDay: day, untilDay: day, timeZone }, sessionLimit: DAY_SESSION_LIMIT },
    {
      record(record, counted) {
        if (counted) {
          hours.add(record);
          if (record.sessionId.length > 0) sessions.add(`${record.provider}\n${record.sessionId}`);
        } else if (record.provider === "cora" && slotAt(slots, record.timestampMs) >= 0) {
          studioTokens += totalTokens(record.totals);
        }
        if (!inRange(record.timestampMs)) return;
        const provider = limitProviderOf(record.provider, record.model);
        if (provider !== null) {
          (activeMinutes[provider] ??= new Set()).add(Math.floor(record.timestampMs / 60_000));
        }
      },
      file(file, records, provider) {
        if (provider !== "codex" || codexFiles.has(basename(file.path))) return;
        if (records.some((record) => inRange(record.timestampMs))) codexFiles.set(basename(file.path), file);
      },
    },
  );

  const codexReadings: CodexLogReading[] = [];
  for (const file of codexFiles.values()) {
    for (const reading of await codexFileReadings(file)) if (inRange(reading.t)) codexReadings.push(reading);
  }
  return {
    summary,
    slots,
    hours: hours.finish(),
    sessionCount: sessions.size,
    studioTokens,
    activeMinutes,
    activitySinceMs,
    codexReadings,
  };
}
