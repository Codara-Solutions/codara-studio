import { useCallback, useEffect, useRef, useState } from "react";
import type { UsageSummary, UsageSummaryInput } from "@shared/usage-analytics";
import type { UsageDaySummary } from "@shared/usage-day";

// Reopening the tab, or flipping back to a window already fetched, reuses the
// last answer inside this window instead of re-running a scan that takes
// seconds on a large history. A reload always bypasses it.
const SUMMARY_TTL_MS = 2 * 60 * 1000;
/** A person stepping through days would otherwise keep every one of them. */
const CACHED_ANSWERS = 24;
const summaryCache = new Map<string, { fetchedAtMs: number; summary: UsageSummary | UsageDaySummary }>();

export interface UsageData {
  /** The last answer, which may still be for the window asked for before. */
  summary: UsageSummary | null;
  /** The same answer when it is a day by the hour. */
  detail: UsageDaySummary | null;
  error: string | null;
  loading: boolean;
  /** `summary` is for another window than the one asked for. */
  switching: boolean;
  /** Makes the next change of `input` read again. */
  reload: () => void;
}

/** What the agents on this computer used in a window, or in one day by the
 * hour. Reads when `input` changes; needs nothing from the Usage page. */
export function useUsageData(input: UsageSummaryInput, hourly = false): UsageData {
  const [summary, setSummary] = useState<UsageSummary | UsageDaySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Guards against a slow earlier scan resolving after a newer one and
  // overwriting it with a stale window's numbers.
  const requestRef = useRef(0);
  const pendingForceRef = useRef(false);

  const load = useCallback(async (force: boolean) => {
    const key = `${input.sinceDay}|${input.untilDay}|${input.timeZone}|${hourly}`;
    const cached = summaryCache.get(key);
    const request = (requestRef.current += 1);
    if (!force && cached && Date.now() - cached.fetchedAtMs < SUMMARY_TTL_MS) {
      setSummary(cached.summary);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await (hourly
        ? window.spark.usageAnalytics.day({ day: input.sinceDay, timeZone: input.timeZone })
        : window.spark.usageAnalytics.summary(input));
      if (requestRef.current !== request) return;
      summaryCache.delete(key);
      summaryCache.set(key, { fetchedAtMs: Date.now(), summary: next });
      if (summaryCache.size > CACHED_ANSWERS) summaryCache.delete(summaryCache.keys().next().value!);
      setSummary(next);
    } catch (err) {
      if (requestRef.current !== request) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestRef.current === request) setLoading(false);
    }
  }, [input, hourly]);

  useEffect(() => {
    const force = pendingForceRef.current;
    pendingForceRef.current = false;
    void load(force);
  }, [load]);

  const reload = useCallback(() => { pendingForceRef.current = true; }, []);
  const detail = summary !== null && "slots" in summary ? summary : null;
  return {
    summary,
    detail,
    error,
    loading,
    switching: loading && summary !== null &&
      (summary.sinceDay !== input.sinceDay || summary.untilDay !== input.untilDay || (detail !== null) !== hourly),
    reload,
  };
}
