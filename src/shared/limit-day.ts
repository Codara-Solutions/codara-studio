// How one account's limits moved during a day, and how much of it this
// computer can explain.
//
// The evidence is two independent records: readings of the limit (what the
// provider says is used, whoever used it) and the minutes in which this
// computer spent tokens of that provider. A rise with no such minute near it
// was used somewhere else. A rise with one cannot be split: a limit moves by
// an unpublished formula, so any share would be invented.

import type { DaySlot, LimitProvider } from "./usage-day";
import { slotAt } from "./usage-day";

export interface LimitReading {
  t: number;
  provider: LimitProvider;
  /** Opaque id of the account, or null when the source does not name one. */
  account: string | null;
  windowId: string;
  /** Window length as people say it: "5-hour", "7-day". */
  label: string;
  used: number;
  resetsAt: number | null;
  /** The account was the one Studio starts agents with. */
  active: boolean;
}

export type LimitRiseCause =
  /** Nothing on this computer used the provider around it. */
  | "elsewhere"
  /** This computer used the provider then; other devices may have too. */
  | "mixed"
  /** Too small to tell from rounding, or outside what this computer recorded. */
  | "unclear";

export interface LimitRise {
  /** The reading before the rise (or the reset, when one came between). */
  fromMs: number;
  toMs: number;
  points: number;
  cause: LimitRiseCause;
  /** Hours it is spread over: the same one twice unless readings were missing. */
  fromSlot: number;
  toSlot: number;
}

export interface LimitSeries {
  provider: LimitProvider;
  account: string | null;
  windowId: string;
  label: string;
  /** Unbroken stretches of readings. A new one starts at a reset or after a
   * time without readings; nothing is known in between. */
  lines: { t: number; used: number }[][];
  resets: number[];
  rises: LimitRise[];
  risePoints: number;
  elsewherePoints: number;
  unclearPoints: number;
  active: boolean;
  /** Some readings came from Codex's own session logs. */
  fromLogs: boolean;
}

export interface LimitDay {
  series: LimitSeries[];
  /** When Studio's own limit history starts, or null when it has none. */
  historySince: number | null;
  /** Providers whose sessions from that day may already be deleted here. */
  incomplete: LimitProvider[];
}

/** Readings further apart than this are a gap: Studio was closed or offline.
 * It must stay above the recorder's heartbeat plus one poll. */
export const LIMIT_GAP_MS = 25 * 60_000;
/** Two resets this close are one window: a reset computed from "in N seconds"
 * moves a little with every read. */
export const SAME_RESET_MS = 5 * 60_000;
/** Tokens this long before the previous reading can still be behind a rise
 * after it: providers count a request when it ends, and report late. */
const BEFORE_MS = 10 * 60_000;
/** A long answer is written to the transcript after its tokens were counted. */
const AFTER_MS = 3 * 60_000;
/** Providers report whole points, so one point alone can be rounding. */
const MIN_ELSEWHERE_POINTS = 1.5;
/** A fall this big without a new reset time is a limit given back. */
const DROP_POINTS = 5;

export interface LimitDayInput {
  /** From before the day too, so its first rise has something to start from. */
  readings: readonly LimitReading[];
  slots: readonly DaySlot[];
  /** Minutes (epoch ms / 60,000) with tokens of each provider here. */
  activeMinutes: Partial<Record<LimitProvider, ReadonlySet<number>>>;
  /** Activity before this moment was not looked at. */
  activitySinceMs: number;
  historySince: number | null;
  incomplete: readonly LimitProvider[];
  /** Series (account, newline, window id) with readings from session logs. */
  fromLogs?: ReadonlySet<string>;
}

function usedHere(minutes: ReadonlySet<number> | undefined, fromMs: number, toMs: number): boolean {
  if (!minutes || minutes.size === 0) return false;
  const last = Math.floor((toMs + AFTER_MS) / 60_000);
  const first = Math.floor((fromMs - BEFORE_MS) / 60_000);
  for (let minute = first; minute <= last; minute += 1) if (minutes.has(minute)) return true;
  return false;
}

/** When the window of `a` ended before `b` was read, or null if it did not. */
export function resetBetween(a: LimitReading, b: LimitReading): number | null {
  const passed = a.resetsAt !== null && a.resetsAt <= b.t ? Math.max(a.t, a.resetsAt) : null;
  if (a.resetsAt !== null && b.resetsAt !== null && Math.abs(b.resetsAt - a.resetsAt) < SAME_RESET_MS) {
    return a.used - b.used >= DROP_POINTS ? b.t : null;
  }
  if (passed !== null) return passed;
  return a.used - b.used >= DROP_POINTS ? b.t : null;
}

function buildSeries(readings: LimitReading[], input: LimitDayInput): LimitSeries | null {
  const { slots } = input;
  const dayStart = slots[0].startMs;
  const dayEnd = slots[slots.length - 1].endMs;
  const provider = readings[0].provider;
  const minutes = input.activeMinutes[provider];
  const lines: LimitSeries["lines"] = [];
  const resets: number[] = [];
  const rises: LimitRise[] = [];
  let previous: LimitReading | null = null;
  // The most the window has shown. A reading can dip a point and come back,
  // which must not count as a rise.
  let high = 0;
  let inDay = 0;

  for (const reading of readings) {
    if (reading.t >= dayEnd) break;
    const here = reading.t >= dayStart;
    if (here) inDay += 1;
    let broke = true;
    if (previous !== null) {
      const reset = resetBetween(previous, reading);
      // A limit given back early lands on a level nobody watched it reach.
      const givenBack = reset === reading.t && !(previous.resetsAt !== null && previous.resetsAt <= reading.t) &&
        !(reading.resetsAt !== null && previous.resetsAt !== null && reading.resetsAt - previous.resetsAt >= SAME_RESET_MS);
      if (reset !== null) {
        // An idle window's reset can pass unseen by anyone: nothing was used.
        if (reset >= dayStart && previous.used > 0) resets.push(reset);
        high = givenBack ? reading.used : 0;
      }
      const from = reset !== null && reset < reading.t ? reset : previous.t;
      const points = reading.used - high;
      if (here && points > 0) {
        const known = from - BEFORE_MS >= input.activitySinceMs && !input.incomplete.includes(provider);
        const toSlot = slotAt(slots, reading.t);
        rises.push({
          fromMs: from,
          toMs: reading.t,
          points,
          cause: usedHere(minutes, from, reading.t) ? "mixed" : known ? "elsewhere" : "unclear",
          fromSlot: reading.t - from > LIMIT_GAP_MS ? Math.max(0, slotAt(slots, from)) : toSlot,
          toSlot,
        });
      }
      broke = reset !== null || reading.t - previous.t > LIMIT_GAP_MS;
    }
    high = Math.max(high, reading.used);
    if (here) {
      if (broke || lines.length === 0) {
        // The stretch carries on from before midnight: start it at the edge.
        lines.push(!broke && previous ? [{ t: dayStart, used: previous.used }] : []);
      }
      lines[lines.length - 1].push({ t: reading.t, used: reading.used });
    }
    previous = reading;
  }
  if (inDay === 0) return null;

  // One point on its own may be this computer's earlier use tipping over a
  // rounding edge, so a stretch of idle rises has to add up first.
  for (let index = 0; index < rises.length; ) {
    let end = index;
    let sum = 0;
    while (end < rises.length && rises[end].cause === "elsewhere" &&
      (end === index || !usedHere(minutes, rises[end - 1].toMs, rises[end].fromMs))) {
      sum += rises[end].points;
      end += 1;
    }
    if (sum > 0 && sum < MIN_ELSEWHERE_POINTS) {
      for (let at = index; at < end; at += 1) rises[at].cause = "unclear";
    }
    index = Math.max(end, index + 1);
  }

  const sum = (cause?: LimitRiseCause) =>
    rises.reduce((total, rise) => total + (cause === undefined || rise.cause === cause ? rise.points : 0), 0);
  return {
    provider,
    account: readings[0].account,
    windowId: readings[0].windowId,
    label: readings[0].label,
    lines,
    resets,
    rises,
    risePoints: sum(),
    elsewherePoints: sum("elsewhere"),
    unclearPoints: sum("unclear"),
    active: readings.some((reading) => reading.active && reading.t >= dayStart && reading.t < dayEnd),
    fromLogs: input.fromLogs?.has(`${readings[0].account ?? ""}\n${readings[0].windowId}`) ?? false,
  };
}

const PROVIDERS: readonly LimitProvider[] = ["anthropic", "openai-codex", "xai", "antigravity"];

export function buildLimitDay(input: LimitDayInput): LimitDay {
  const groups = new Map<string, LimitReading[]>();
  if (input.slots.length > 0) {
    for (const reading of [...input.readings].sort((a, b) => a.t - b.t)) {
      const key = `${reading.provider}\n${reading.account ?? ""}\n${reading.windowId}`;
      const group = groups.get(key);
      if (group) group.push(reading);
      else groups.set(key, [reading]);
    }
  }
  const series = [...groups.values()].flatMap((readings) => buildSeries(readings, input) ?? []);
  series.sort((a, b) =>
    PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider) ||
    Number(b.active) - Number(a.active) ||
    b.risePoints - a.risePoints ||
    (a.account ?? "").localeCompare(b.account ?? "") ||
    a.label.localeCompare(b.label));
  return { series, historySince: input.historySince, incomplete: [...input.incomplete] };
}

/* ── Codex's own readings ────────────────────────────────────────────────── */

/** A limit reading Codex wrote into a session log. It names no account. */
export interface CodexLogReading {
  t: number;
  label: string;
  used: number;
  resetsAt: number;
}

/**
 * Adds Codex's own readings to Studio's. A reset time identifies one account's
 * window, so a log reading that shares one with Studio's readings belongs to
 * that account. The rest go into strands of their own: windows that follow one
 * another are one strand, windows that overlap must be different accounts.
 */
export function mergeCodexLogReadings(
  recorded: readonly LimitReading[],
  logs: readonly CodexLogReading[],
): { readings: LimitReading[]; fromLogs: Set<string> } {
  const readings = [...recorded];
  const fromLogs = new Set<string>();
  const codex = recorded.filter((reading) => reading.provider === "openai-codex");
  type Strand = { label: string; resetsAt: number; items: CodexLogReading[] };
  const strands: Strand[] = [];
  const windows = new Map<string, { account: string | null; windowId: string; active: boolean; resetsAt: number }[]>();
  for (const { label, account, windowId, active, resetsAt } of codex) {
    if (resetsAt === null) continue;
    const known = windows.get(label) ?? [];
    if (!known.some((entry) => entry.account === account && Math.abs(entry.resetsAt - resetsAt) < SAME_RESET_MS)) {
      known.push({ account, windowId, active, resetsAt });
      windows.set(label, known);
    }
  }
  // Sessions running side by side each log the last value they saw, so an
  // older, lower one can arrive after a newer one.
  const highest = new Map<string, number>();
  const add = (log: CodexLogReading, key: string, to: Omit<LimitReading, "t" | "used" | "resetsAt" | "provider" | "label">) => {
    const windowKey = `${key}\n${log.label}\n${Math.round(log.resetsAt / SAME_RESET_MS)}`;
    const used = Math.max(log.used, highest.get(windowKey) ?? 0);
    highest.set(windowKey, used);
    readings.push({ t: log.t, provider: "openai-codex", label: log.label, used, resetsAt: log.resetsAt, ...to });
    fromLogs.add(`${to.account ?? ""}\n${to.windowId}`);
  };

  for (const log of [...logs].sort((a, b) => a.t - b.t)) {
    const match = windows.get(log.label)?.find((entry) => Math.abs(entry.resetsAt - log.resetsAt) < SAME_RESET_MS);
    if (match) {
      add(log, match.account ?? "", { account: match.account, windowId: match.windowId, active: match.active });
      continue;
    }
    // Nothing used yet: the reset is still "five hours from now" and moves on.
    const strand = strands.find((entry) => entry.label === log.label &&
      (Math.abs(entry.resetsAt - log.resetsAt) < SAME_RESET_MS || log.t >= entry.resetsAt - SAME_RESET_MS ||
        entry.items[entry.items.length - 1].used === 0));
    if (strand) {
      strand.resetsAt = log.resetsAt;
      strand.items.push(log);
    } else {
      strands.push({ label: log.label, resetsAt: log.resetsAt, items: [log] });
    }
  }

  for (const label of new Set(strands.map((strand) => strand.label))) {
    const sameLabel = strands.filter((strand) => strand.label === label);
    const accounts = new Map((windows.get(label) ?? []).map((entry) => [entry.account, entry]));
    sameLabel.forEach((strand, index) => {
      // With one account and one strand there is nothing to mix up.
      const only = sameLabel.length === 1 && accounts.size === 1 ? [...accounts.values()][0] : null;
      const to = only
        ? { account: only.account, windowId: only.windowId, active: only.active }
        : { account: null, windowId: `log-${label}-${index}`, active: false };
      for (const log of strand.items) add(log, to.windowId, to);
    });
  }
  return { readings, fromLogs };
}
