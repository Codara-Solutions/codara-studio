// The usage forecast, shared by the title bar, the usage panel and the
// Usage tab. One read serves all three; the main process caches the scan.

import { useEffect, useState } from "react";
import type { UsageForecastReport } from "@shared/usage-forecast";

const FRESH_MS = 60_000;
const POLL_MS = 5 * 60_000;
/** Delay before the title bar kicks off its first background forecast scan on
 * boot so startup does not spawn the usage-scan worker while panes restore. */
export const BOOT_FORECAST_DEFER_MS = 15_000;
const PERSISTED_FORECAST_KEY = "codara:usageForecast:lastReport";
const PERSISTED_FORECAST_MAX_AGE_MS = 6 * 60 * 60_000;

function readPersistedForecast(): UsageForecastReport | null {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage) return null;
    const raw = storage.getItem(PERSISTED_FORECAST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: unknown; report?: unknown } | null;
    if (!parsed || typeof parsed.at !== "number" || Date.now() - parsed.at > PERSISTED_FORECAST_MAX_AGE_MS) {
      return null;
    }
    const report = parsed.report as UsageForecastReport | null | undefined;
    if (!report || typeof report !== "object" || !Array.isArray(report.windows)) return null;
    return report;
  } catch {
    return null;
  }
}

function writePersistedForecast(report: UsageForecastReport | null): void {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage) return;
    if (!report) {
      storage.removeItem(PERSISTED_FORECAST_KEY);
      return;
    }
    storage.setItem(PERSISTED_FORECAST_KEY, JSON.stringify({ at: Date.now(), report }));
  } catch {
    // Storage quota or unavailable storage: keep in-memory cache only.
  }
}

let cached: { at: number; report: UsageForecastReport | null } | null = null;
let inflight: Promise<UsageForecastReport | null> | null = null;
let forcedAfter: Promise<UsageForecastReport | null> | null = null;
/** Bumped when the report is forgotten: a read that started before must not
 * bring back a report from before the feature was turned off. */
let generation = 0;

/** A new report, or why the last read failed (the report then stays). */
export type UsageForecastUpdate = { report: UsageForecastReport | null } | { error: string };
const listeners = new Set<(update: UsageForecastUpdate) => void>();
let pollTimer: number | null = null;
let visibilityListener: (() => void) | null = null;
let missedWhileHidden = false;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function loadUsageForecast(force = false): Promise<UsageForecastReport | null> {
  if (!force && cached && Date.now() - cached.at < FRESH_MS) return Promise.resolve(cached.report);
  if (inflight) {
    if (!force) return inflight;
    // A forced read waits for the one in flight and then reads again, since
    // the one in flight may predate the change that forced it. Every forced
    // read that arrives meanwhile shares that one second read.
    if (!forcedAfter) {
      const waited = generation;
      const after: Promise<UsageForecastReport | null> = inflight
        .catch(() => null)
        .then(() => {
          if (forcedAfter === after) forcedAfter = null;
          return waited === generation ? loadUsageForecast(true) : null;
        });
      forcedAfter = after;
    }
    return forcedAfter;
  }
  const started = generation;
  const read: Promise<UsageForecastReport | null> = window.spark.usageAnalytics
    .forecast()
    .then(
      (report) => {
        if (started !== generation) return null;
        cached = { at: Date.now(), report };
        writePersistedForecast(report);
        for (const listener of listeners) listener({ report });
        return report;
      },
      (err: unknown) => {
        if (started === generation) {
          for (const listener of listeners) listener({ error: messageOf(err) });
        }
        throw err;
      },
    )
    .finally(() => {
      if (inflight === read) inflight = null;
    });
  inflight = read;
  return read;
}

/**
 * Follows the forecast while the feature is on. However many meters and tabs
 * watch it, one timer reads it every POLL_MS: each read builds a report in
 * the main process, so one per view would multiply that work.
 */
export function watchUsageForecast(listener: (update: UsageForecastUpdate) => void): () => void {
  listeners.add(listener);
  if (pollTimer === null) {
    pollTimer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        missedWhileHidden = true;
        return;
      }
      missedWhileHidden = false;
      void loadUsageForecast().catch(() => undefined);
    }, POLL_MS);
  }
  if (visibilityListener === null && typeof document !== "undefined") {
    visibilityListener = () => {
      if (document.visibilityState === "visible" && missedWhileHidden) {
        missedWhileHidden = false;
        void loadUsageForecast().catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", visibilityListener);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      if (visibilityListener !== null && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", visibilityListener);
        visibilityListener = null;
      }
      missedWhileHidden = false;
    }
  };
}

/** Forgets the last report, so turning the feature back on never shows one
 * from before it was off. */
export function forgetUsageForecast(): void {
  generation += 1;
  cached = null;
  inflight = null;
  forcedAfter = null;
  writePersistedForecast(null);
}

export interface UsageForecastState {
  report: UsageForecastReport | null;
  loading: boolean;
  error: string | null;
}

export interface UseUsageForecastOptions {
  /** Delay the initial IPC refresh when no in-memory report is cached yet. */
  deferMs?: number;
}

export function useUsageForecast(
  enabled: boolean,
  options?: UseUsageForecastOptions,
): UsageForecastState {
  const deferMs = options?.deferMs ?? 0;
  const [report, setReport] = useState<UsageForecastReport | null>(() =>
    enabled ? (cached?.report ?? readPersistedForecast()) : null,
  );
  const [loading, setLoading] = useState(enabled && cached === null && deferMs <= 0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      forgetUsageForecast();
      setReport(null);
      setLoading(false);
      return;
    }
    let alive = true;
    const unwatch = watchUsageForecast((update) => {
      if (!alive) return;
      if ("error" in update) {
        setError(update.error);
        return;
      }
      setReport(update.report);
      setError(null);
      setLoading(false);
    });

    const runFetch = () => {
      if (!alive) return;
      if (!cached || Date.now() - cached.at >= FRESH_MS) setLoading(true);
      loadUsageForecast()
        .then((next) => {
          if (!alive) return;
          setReport(next);
          setError(null);
        })
        .catch((err: unknown) => {
          if (alive) setError(messageOf(err));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    };

    let deferTimer: number | null = null;
    if (cached !== null || deferMs <= 0) {
      runFetch();
    } else {
      deferTimer = window.setTimeout(() => {
        deferTimer = null;
        runFetch();
      }, deferMs);
    }

    return () => {
      alive = false;
      if (deferTimer !== null) window.clearTimeout(deferTimer);
      unwatch();
    };
  }, [enabled, deferMs]);

  return { report, loading, error };
}
