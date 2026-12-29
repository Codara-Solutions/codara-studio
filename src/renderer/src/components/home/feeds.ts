import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { LimitWeek } from "@shared/home-data";
import type { HomeLimitProvider } from "@shared/home-layout";
import { buildDailyTotals, type DayTotals } from "../usage/usage-derive";
import { enumerateDays, makeUsageWindow, resolveLocalTimeZone } from "@shared/usage-analytics";
import { useSubscriptionUsage } from "../SubscriptionUsage";
import { useRosterAccounts } from "../UsageMeters";
import { antigravityLimits, glanceLimits, type GlanceLimit } from "../usage/usage-glance";
import { providerMeter } from "../usage/usage-meters";
import { buildUsageRoster } from "../usage/usage-roster";
import { useAntigravityQuota } from "../usage/useAntigravityQuota";
import { useUsageData } from "../usage/useUsageData";

// What several widgets read, once for the page.

/** Runs `run` every `ms` while the window can be seen. */
export function useWhileVisible(run: () => void, ms: number): void {
  const live = useRef(run);
  live.current = run;
  useEffect(() => {
    let last = Date.now();
    const check = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < ms) return;
      last = Date.now();
      live.current();
    };
    const timer = window.setInterval(check, Math.min(ms, 60_000));
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ms]);
}

export interface ProviderLimits {
  provider: HomeLimitProvider;
  name: string;
  account: string | null;
  limits: GlanceLimit[];
  /** Why there are no numbers. */
  problem: string | null;
}

const CONNECTED = "codara.home.connected";
const PROVIDER_IDS: readonly string[] = ["anthropic", "openai-codex", "xai", "antigravity"];

function lastConnected(): HomeLimitProvider[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(CONNECTED) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is HomeLimitProvider => PROVIDER_IDS.includes(id as string)) : [];
  } catch {
    return [];
  }
}

export interface LimitsFeed {
  providers: ProviderLimits[];
  /** Connected providers that report limits; those of the last visit until this one knows. */
  connected: HomeLimitProvider[];
  settled: boolean;
}

export function useLimitsFeed(): LimitsFeed {
  const { overview, loading, load } = useSubscriptionUsage();
  useWhileVisible(() => load(false, { quiet: true }), 5 * 60_000);
  const { accounts, cli } = useRosterAccounts();
  const { account } = useAntigravityQuota();
  const [remembered] = useState(lastConnected);
  const nowMs = Date.now();
  const providers: ProviderLimits[] = buildUsageRoster({ usage: overview, accounts, cli, usageLoading: loading }).flatMap((entry) => {
    const meter = providerMeter(entry, entry.name, { accounts, choice: "both", nowMs, loading });
    if (!meter) return [];
    const limits = glanceLimits(entry.usage);
    return [{
      provider: entry.provider, name: entry.name, account: entry.active?.label ?? null, limits,
      problem: limits.length ? null : loading ? "Checking the limits…" : entry.detail ?? "Could not read the limits yet.",
    }];
  });
  if (account?.state === "signed-in") {
    const limits = antigravityLimits(account, nowMs);
    providers.push({
      provider: "antigravity", name: "Antigravity", account: null, limits, problem: limits.length ? null : "Antigravity did not report its limits.",
    });
  }
  const settled = accounts !== null && !loading && account !== null;
  const key = providers.map((entry) => entry.provider).join(",");
  const connected = useMemo(
    () => [...new Set([...providers.map((entry) => entry.provider), ...(settled ? [] : remembered)])],
    [key, settled, remembered],
  );
  useEffect(() => {
    if (!settled) return;
    try {
      window.localStorage.setItem(CONNECTED, JSON.stringify(key ? key.split(",") : []));
    } catch {
      // Only costs a card appearing a moment later next time.
    }
  }, [settled, key]);
  return { providers, connected, settled };
}

export const LimitsContext = createContext<LimitsFeed>({ providers: [], connected: [], settled: false });

const WEEK_READ_MS = 5 * 60_000;
let week: { at: number; value: Promise<LimitWeek> } | null = null;

export function useLimitWeek(): { week: LimitWeek | null; failed: boolean } {
  const [state, setState] = useState<{ week: LimitWeek | null; failed: boolean }>({ week: null, failed: false });
  const [epoch, setEpoch] = useState(0);
  useWhileVisible(() => setEpoch((value) => value + 1), WEEK_READ_MS);
  useEffect(() => {
    let current = true;
    // Every limits card asks for the same week.
    if (!week || Date.now() - week.at >= WEEK_READ_MS - 1_000) week = { at: Date.now(), value: window.spark.home.limits() };
    const asked = week;
    asked.value.then(
      (value) => { if (current) setState({ week: value, failed: false }); },
      () => {
        if (week === asked) week = null;
        if (current) setState((last) => ({ week: last.week, failed: true }));
      },
    );
    return () => { current = false; };
  }, [epoch]);
  return state;
}

export interface UsageFeed {
  days: DayTotals[] | null;
  error: string | null;
  retry: () => void;
}

export const SMALL_WEEKS = 20;
export const WIDE_WEEKS = 44;

/** Tokens a day, for as many days as the widest activity card draws. */
export function useUsageFeed(wide: boolean): UsageFeed {
  const [epoch, setEpoch] = useState(0);
  const input = useMemo(
    () => makeUsageWindow((wide ? WIDE_WEEKS : SMALL_WEEKS) * 7, new Date(), resolveLocalTimeZone()),
    [wide, epoch],
  );
  const { summary, error, reload } = useUsageData(input);
  const again = () => {
    reload();
    setEpoch((value) => value + 1);
  };
  useWhileVisible(again, 10 * 60_000);
  const days = useMemo(
    () => (summary ? buildDailyTotals(enumerateDays(summary.sinceDay, summary.untilDay), summary.buckets) : null),
    [summary],
  );
  return { days, error, retry: again };
}

/** Null until a widget asks: a page without them must not scan a year of transcripts. */
export const UsageContext = createContext<{ feed: UsageFeed | null; want: () => void }>({ feed: null, want: () => undefined });

export function useSharedUsage(): UsageFeed | null {
  const { feed, want } = useContext(UsageContext);
  useEffect(want, [want]);
  return feed;
}
