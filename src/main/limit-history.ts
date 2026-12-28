// What each account's limits read over time, for the Usage page's day view.
//
// Studio reads the limits anyway (the status bar polls them and every finished
// turn nudges a read); this keeps those readings. It never asks a provider for
// anything itself.
//
// One small file per UTC day under limit-history/, replaced atomically: a
// damaged or lost file costs that day only, and dropping old days is a delete.
// Files hold opaque account ids, percentages and times. No emails, no tokens.

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { codaraHome } from "./codara-home";
import { sweepAtomicTemps, writeFileAtomic } from "./fs-atomic";
import type { AntigravityAccount } from "@shared/antigravity-account";
import { SAME_RESET_MS, type LimitReading } from "../shared/limit-day";
import type { LimitProvider } from "@shared/usage-day";
import type { PiUsageOverview } from "@shared/types";

/** An unchanged reading is written this often, so a flat line can be told from
 * hours in which Studio was closed. LIMIT_GAP_MS depends on it. */
export const HEARTBEAT_MS = 15 * 60_000;
/** The longest range the Usage page offers, and a little more. */
export const KEEP_DAYS = 400;
/** Far above what a day of polling can produce. */
export const MAX_SAMPLES_PER_DAY = 6000;
const MAX_FILE_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;
const VERSION = 1;
const FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;
/** Written by builds up to December 2026, which forecast from it. */
const OLDER_HISTORY = "usage-history.jsonl";
const PROVIDERS: ReadonlySet<string> = new Set<LimitProvider>(["anthropic", "openai-codex", "xai", "antigravity"]);

type Series = [provider: LimitProvider, account: string, windowId: string, label: string];
type Sample = [t: number, series: number, used: number, resetsAt: number | null, active: 0 | 1];
interface DayFile {
  version: typeof VERSION;
  series: Series[];
  samples: Sample[];
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const keyOf = (series: readonly string[]) => series.slice(0, 3).join("\n");
const round = (value: number) => Math.round(value * 100) / 100;

function validSample(value: unknown, seriesCount: number): value is Sample {
  if (!Array.isArray(value) || value.length < 5) return false;
  const [t, series, used, resetsAt] = value as unknown[];
  return Number.isFinite(t) && Number.isInteger(series) && (series as number) >= 0 && (series as number) < seriesCount &&
    Number.isFinite(used) && (resetsAt === null || Number.isFinite(resetsAt));
}

function parseDay(raw: string): DayFile {
  const file: DayFile = { version: VERSION, series: [], samples: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<DayFile> | null;
    if (parsed?.version !== VERSION || !Array.isArray(parsed.series) || !Array.isArray(parsed.samples)) return file;
    // Samples point into this list by position, so one bad entry spoils it.
    if (!parsed.series.every((row) => Array.isArray(row) && row.length === 4 &&
      row.every((part) => typeof part === "string") && PROVIDERS.has(row[0]))) return file;
    file.series = parsed.series;
    file.samples = parsed.samples.filter((sample) => validSample(sample, file.series.length));
  } catch {
    // Damaged: the day starts over with what is read next.
  }
  return file;
}

export class LimitHistory {
  private readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();
  private opened = false;
  /** The latest day written, to drop old ones when a new one starts. */
  private latestDay = "";
  /** The last reading of each window, written or not. */
  private readonly last = new Map<string, { reading: LimitReading; written: boolean; writtenAt: number }>();
  private salt: string | null = null;

  constructor(private readonly home: string) {
    this.dir = join(home, "limit-history");
  }

  /** Keeps the readings that say something new. */
  record(readings: readonly LimitReading[], nowMs = Date.now()): Promise<void> {
    return this.enqueue(async () => {
      await this.open(nowMs);
      const keep: LimitReading[] = [];
      for (const reading of readings) {
        if (!Number.isFinite(reading.t) || !Number.isFinite(reading.used) || reading.account === null) continue;
        const key = keyOf([reading.provider, reading.account, reading.windowId]);
        const previous = this.last.get(key);
        // The same answer from main's cache, or an older one that came late.
        if (previous && (reading.t < previous.reading.t ||
          (reading.t === previous.reading.t && reading.active === previous.reading.active))) continue;
        const same = previous !== undefined &&
          round(previous.reading.used) === round(reading.used) &&
          previous.reading.active === reading.active &&
          (previous.reading.resetsAt === reading.resetsAt ||
            (previous.reading.resetsAt !== null && reading.resetsAt !== null &&
              Math.abs(previous.reading.resetsAt - reading.resetsAt) < SAME_RESET_MS));
        if (same && reading.t - previous.writtenAt < HEARTBEAT_MS) {
          this.last.set(key, { reading, written: false, writtenAt: previous.writtenAt });
          continue;
        }
        // The end of the flat stretch says when the change began at the
        // earliest, which is what a rise is judged by.
        if (previous && !same && !previous.written) keep.push(previous.reading);
        keep.push(reading);
        this.last.set(key, { reading, written: true, writtenAt: reading.t });
      }
      if (keep.length > 0) await this.append(keep);
    });
  }

  /** Every reading kept between two moments, oldest first, with the latest
   * unwritten ones, so a line reaches the last time the limit was read. */
  read(fromMs: number, toMs: number): Promise<{ readings: LimitReading[]; since: number | null }> {
    return this.enqueue(async () => {
      await this.open(Date.now());
      const readings: LimitReading[] = [];
      for (let day = Date.parse(`${dayOf(fromMs)}T00:00:00Z`); day <= toMs; day += DAY_MS) {
        const { series, samples } = await this.load(dayOf(day));
        for (const [t, index, used, resetsAt, active] of samples) {
          if (t < fromMs || t > toMs) continue;
          const [provider, account, windowId, label] = series[index];
          readings.push({ t, provider, account, windowId, label, used, resetsAt, active: active === 1 });
        }
      }
      for (const { reading, written } of this.last.values()) {
        if (!written && reading.t >= fromMs && reading.t <= toMs) readings.push(reading);
      }
      readings.sort((a, b) => a.t - b.t);
      const first = (await this.days())[0];
      const oldest = first === undefined ? undefined
        : (await this.load(first)).samples.reduce((min, [t]) => Math.min(min, t), Infinity);
      return { readings, since: oldest !== undefined && Number.isFinite(oldest) ? oldest : null };
    });
  }

  /** An id for an account known only by its email, which is not kept. The
   * random part, made on this computer, stops anyone testing emails against it. */
  accountId(email: string): Promise<string> {
    return this.enqueue(async () => {
      if (this.salt === null) {
        const path = join(this.dir, "salt");
        this.salt = await fs.readFile(path, "utf8").catch(() => "");
        if (!/^[0-9a-f]{32}$/.test(this.salt)) {
          await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
          this.salt = randomBytes(16).toString("hex");
          await writeFileAtomic(path, this.salt, { mode: 0o600 });
        }
      }
      return createHash("sha256").update(this.salt).update(email.toLowerCase()).digest("hex").slice(0, 16);
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private path(day: string): string {
    return join(this.dir, `${day}.json`);
  }

  private async days(): Promise<string[]> {
    const names = await fs.readdir(this.dir).catch(() => []);
    return names.flatMap((name) => FILE.exec(name)?.[1] ?? []).sort();
  }

  /** From disk every time: a second Codara on the same home adds to it too. */
  private async load(day: string): Promise<DayFile> {
    try {
      if ((await fs.stat(this.path(day))).size > MAX_FILE_BYTES) return parseDay("");
      return parseDay(await fs.readFile(this.path(day), "utf8"));
    } catch {
      return parseDay("");
    }
  }

  private async open(nowMs: number): Promise<void> {
    if (this.opened) return;
    this.opened = true;
    const days = await this.days();
    if (days.length === 0) await this.importOlder(nowMs).catch(() => undefined);
    else await this.drop(days, nowMs);
    await sweepAtomicTemps(this.path(dayOf(nowMs))).catch(() => undefined);
    // Pick up where the last run stopped, so a restart writes nothing twice.
    for (const day of [dayOf(nowMs - DAY_MS), dayOf(nowMs)]) {
      const { series, samples } = await this.load(day);
      for (const [t, index, used, resetsAt, active] of samples) {
        const [provider, account, windowId, label] = series[index];
        this.last.set(keyOf(series[index]), {
          reading: { t, provider, account, windowId, label, used, resetsAt, active: active === 1 },
          written: true,
          writtenAt: t,
        });
      }
    }
  }

  private async drop(days: string[], nowMs: number): Promise<void> {
    const cutoff = dayOf(nowMs - KEEP_DAYS * DAY_MS);
    for (const day of days) {
      if (day < cutoff) await fs.unlink(this.path(day)).catch(() => undefined);
    }
  }

  private async append(readings: readonly LimitReading[]): Promise<void> {
    const byDay = new Map<string, LimitReading[]>();
    for (const reading of readings) {
      const day = dayOf(reading.t);
      byDay.set(day, [...(byDay.get(day) ?? []), reading]);
    }
    for (const [day, added] of byDay) {
      const file = await this.load(day);
      const index = new Map(file.series.map((series, at) => [keyOf(series), at]));
      for (const { t, provider, account, windowId, label, used, resetsAt, active } of added) {
        if (file.samples.length >= MAX_SAMPLES_PER_DAY) break;
        const series: Series = [provider, account ?? "", windowId.slice(0, 80), label.slice(0, 80)];
        let at = index.get(keyOf(series));
        if (at === undefined) {
          at = file.series.push(series) - 1;
          index.set(keyOf(series), at);
        }
        file.samples.push([t, at, round(used), resetsAt, active ? 1 : 0]);
      }
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.path(day), JSON.stringify(file), { mode: 0o600 });
      if (day > this.latestDay) {
        if (this.latestDay !== "") await this.drop(await this.days(), Date.parse(day));
        this.latestDay = day;
      }
    }
  }

  /** Earlier builds kept the same readings for the forecast. */
  private async importOlder(nowMs: number): Promise<void> {
    const raw = await fs.readFile(join(this.home, OLDER_HISTORY), "utf8").catch(() => "");
    const readings: LimitReading[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const t = Number(row.t);
        if (!PROVIDERS.has(String(row.provider)) || typeof row.profileId !== "string" || typeof row.windowId !== "string" ||
          typeof row.label !== "string" || typeof row.used !== "number" || typeof row.resetsAt !== "number" ||
          !(t > nowMs - KEEP_DAYS * DAY_MS && t <= nowMs)) continue;
        readings.push({
          t, provider: row.provider as LimitProvider, account: row.profileId, windowId: row.windowId,
          label: row.label, used: row.used, resetsAt: row.resetsAt, active: false,
        });
      } catch {
        // A line cut short by a crash.
      }
    }
    if (readings.length > 0) await this.append(readings);
  }
}

let history: LimitHistory | null = null;

export function limitHistory(): LimitHistory {
  return (history ??= new LimitHistory(codaraHome()));
}

/** The whole-plan windows of one read. A reading kept from before a failed
 * check describes an earlier moment that is already recorded. */
export function readingsFromOverview(overview: PiUsageOverview): LimitReading[] {
  return (overview.profiles ?? []).flatMap((profile) => {
    const t = Date.parse(profile.checkedAt);
    if (profile.status !== "ok" || profile.staleReason !== undefined || Number.isNaN(t)) return [];
    return profile.windows.flatMap((window): LimitReading[] => {
      if (window.scope !== undefined && window.scope.kind !== "general") return [];
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
      return [{
        t,
        provider: profile.provider,
        account: profile.profileId,
        windowId: window.id,
        label: window.label,
        used: window.usedPercent,
        resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
        active: profile.isDefault,
      }];
    });
  });
}

export async function recordOverview(overview: PiUsageOverview): Promise<void> {
  await limitHistory().record(readingsFromOverview(overview));
}

/** Only the Gemini limits: the other models Antigravity offers are not what
 * its own agent spends. */
export async function recordAntigravity(account: AntigravityAccount, t: number): Promise<void> {
  if (account.state !== "signed-in" || !account.email) return;
  const quotas = account.quotas.filter((quota) => /gemini/i.test(quota.group));
  if (quotas.length === 0) return;
  const id = await limitHistory().accountId(account.email);
  await limitHistory().record(quotas.map((quota) => ({
    t,
    provider: "antigravity",
    account: id,
    windowId: `${quota.group} ${quota.window}`.toLowerCase(),
    label: quota.window === "weekly" ? "7-day" : "5-hour",
    used: (1 - quota.remaining) * 100,
    resetsAt: quota.resetAt ?? null,
    active: true,
  })));
}
