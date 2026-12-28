import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  enumerateDays,
  makeUsageWindow,
  resolveLocalTimeZone,
  type UsageProviderKind,
  type UsageSessionRow,
  type UsageSummary,
  type UsageSummaryInput,
} from "@shared/usage-analytics";
import { DAY_PATTERN, type UsageDaySummary } from "@shared/usage-day";
import Segmented from "./Segmented";
import { UsageForecastSection } from "./UsageForecast";
import { useUsageForecast } from "./useUsageForecast";
import { useSubscriptionUsage } from "../SubscriptionUsage";
import { LiveLimits } from "./LiveLimits";
import { useAntigravityQuota } from "./useAntigravityQuota";
import DailyUsageChart from "./DailyUsageChart";
import DayPicker from "./DayPicker";
import IntensityGrid from "./IntensityGrid";
import UsageDayView, { DayNotes, HourTable } from "./UsageDayView";
import { buildHourRows, busiestHour, clockLabel, formatDayLong, hourLabel, noLimitsText } from "./usage-day-derive";
import "./usage-page.css";
import { usePreferences } from "../../preferences/usePreferences";
import { useTabViewMemory, type TabViewPatch } from "../../tabs/tabView";
import type { UsageTabView } from "../../tabs/types";
import {
  formatCount,
  formatDayRange,
  formatDayShort,
  formatPercent,
  formatShare,
  formatTokens,
  formatUsd,
  spansYears,
} from "./usage-format";
import { CARD, CARD_HINT, CARD_TITLE, LABEL, MONO, PROVIDER_COLOR, PROVIDER_LABEL, ProviderMark, costText, type UsageMetric } from "./usage-look";
import { useUsageData } from "./useUsageData";
import {
  buildDailyTotals,
  buildModelRows,
  buildProjectRows,
  buildProviderCards,
  busiestDay,
  PROVIDER_READING_ORDER,
  summarizeBuckets,
  type DayTotals,
  type ModelRow,
  type ProjectRow,
  type ProviderCardData,
  type SummaryTotals,
} from "./usage-derive";

// The Usage page: local agent usage and estimated cost.
// The scan lives in the main process; this file is display only.

const WINDOW_OPTIONS: ReadonlyArray<{ days: number; label: string }> = [
  { days: 7, label: "7d" },
  { days: 30, label: "30d" },
  { days: 90, label: "90d" },
  { days: 365, label: "1y" },
];

const LONGEST_WINDOW_DAYS = 365;
/** The switch's first option: today by the hour. */
const TODAY = "today";

// The page is machine-wide: one record whatever the workspace.
const USAGE_SCOPE = "usage";

// How many trailing days the intensity grid shows at most.
const INTENSITY_DAYS = 42;
const RECENT_SESSIONS_SHOWN = 12;

/**
 * A provider's mark in its colour. The mark alone is the only thing telling
 * two rows of the same model apart (Claude Code's and Cora's), so its name
 * rides along for screen readers and as a tooltip.
 */
function ProviderBadge({
  provider,
  size = 12,
}: {
  provider: UsageProviderKind;
  size?: number;
}) {
  return (
    <span
      title={PROVIDER_LABEL[provider]}
      aria-label={PROVIDER_LABEL[provider]}
      style={{ display: "flex", color: PROVIDER_COLOR[provider] }}
    >
      <ProviderMark provider={provider} size={size} />
      <span className="spark-sr-only">{PROVIDER_LABEL[provider]}</span>
    </span>
  );
}

/** "day" lists the days of a range, or the sessions of a single day. */
type UsageBreakdown = "agent" | "model" | "project" | "day";

const NOTE: React.CSSProperties = {
  margin: 0,
  fontSize: 11,
  color: "var(--muted)",
};

export default function UsagePage({
  view,
  onViewChange,
  active = true,
}: {
  /** The window, metric and breakdown saved on the tab (UsageTab.view), and where changes go. */
  view?: UsageTabView;
  onViewChange?: (scope: string, patch: TabViewPatch<UsageTabView>) => void;
  active?: boolean;
} = {}) {
  const { preferences } = usePreferences();
  const forecastOn = preferences.usageForecast !== false;
  const forecast = useUsageForecast(forecastOn);
  const { overview, loading: limitsLoading, error: limitsError, load: loadLimits } = useSubscriptionUsage();
  const { account, refresh: refreshQuota } = useAntigravityQuota();
  const limits = <LiveLimits overview={overview} account={account} forecast={forecastOn ? forecast.report : null}
    loading={limitsLoading} error={limitsError} />;
  // A workspace switch unmounts this page: what was chosen comes back from
  // the tab, written at once since each is a click.
  const memory = useTabViewMemory({ scope: USAGE_SCOPE, view, save: onViewChange, active });
  const [windowDays, setWindowDays] = useState<number>(() => {
    const saved = memory.read()?.windowDays;
    return WINDOW_OPTIONS.some((option) => option.days === saved) ? (saved as number) : 30;
  });
  const [metric, setMetric] = useState<UsageMetric>(() => (memory.read()?.metric === "cost" ? "cost" : "tokens"));
  const [breakdown, setBreakdown] = useState<UsageBreakdown>(() => {
    const saved = memory.read()?.breakdown;
    return saved === "project" || saved === "day" || saved === "model" ? saved : "agent";
  });
  // The day shown by the hour: "today", which moves on at midnight, or a date.
  // Null shows the range.
  const [day, setDay] = useState<string | null>(() => {
    const saved = memory.read()?.day;
    return saved === TODAY || (saved !== undefined && DAY_PATTERN.test(saved)) ? saved : null;
  });
  const chosen = useRef({ windowDays, metric, breakdown, day });
  useEffect(() => {
    const last = chosen.current;
    if (last.windowDays === windowDays && last.metric === metric && last.breakdown === breakdown && last.day === day) return;
    chosen.current = { windowDays, metric, breakdown, day };
    memory.write({ windowDays, metric, breakdown, day: day ?? undefined });
  }, [windowDays, metric, breakdown, day, memory]);

  // Bumped by Refresh to re-read the clock. Without it the range would hold the
  // `new Date()` captured when the window length last changed, and a tab left
  // open overnight would keep asking for yesterday.
  const [rangeEpoch, setRangeEpoch] = useState(0);

  const timeZone = useMemo(() => resolveLocalTimeZone(), []);
  const range = useMemo(
    () => makeUsageWindow(windowDays, new Date(), timeZone),
    [windowDays, timeZone, rangeEpoch],
  );
  const today = range.untilDay;
  const target = useMemo((): UsageSummaryInput => {
    if (day === null) return range;
    const picked = day === TODAY || day > today ? today : day;
    return { sinceDay: picked, untilDay: picked, timeZone };
  }, [day, range, today, timeZone]);
  const targetDay = day === null ? null : target.sinceDay;
  const earliestDay = useMemo(
    () => makeUsageWindow(LONGEST_WINDOW_DAYS, new Date(), timeZone).sinceDay,
    [timeZone, rangeEpoch],
  );
  const pickDay = useCallback((picked: string) => setDay(picked === today ? TODAY : picked), [today]);

  const { summary, detail, error, loading, switching, reload } = useUsageData(target, targetDay !== null);

  const refresh = useCallback(() => {
    loadLimits(true);
    refreshQuota();
    reload();
    setRangeEpoch((epoch) => epoch + 1);
  }, [loadLimits, refreshQuota, reload]);

  // Every number on screen comes from `summary`, so the dates, the axis and
  // the day counts come from it too. While another window loads, the last
  // answer stays up under the dates it covers, dimmed, instead of being
  // spread across the new window's days.
  const shownSince = summary?.sinceDay ?? target.sinceDay;
  const shownUntil = summary?.untilDay ?? target.untilDay;

  const days = useMemo(
    () => enumerateDays(shownSince, shownUntil),
    [shownSince, shownUntil],
  );
  const buckets = summary?.buckets ?? [];

  const daily = useMemo(() => buildDailyTotals(days, buckets), [days, buckets]);
  const byDay = useMemo(
    () => new Map(daily.map((entry) => [entry.day, entry])),
    [daily],
  );

  const totals = useMemo(() => summarizeBuckets(buckets), [buckets]);
  const peak = busiestDay(daily);
  const activeDays = daily.filter((day) => day.tokens > 0).length;
  const perActiveDay = activeDays === 0 ? 0 : totals.tokens / activeDays;

  // Each source counts its own distinct sessions, and the three transcript
  // roots are disjoint, so summing them is exact.
  const sessionCount = (summary?.sources ?? []).reduce(
    (total, source) => total + source.distinctSessions,
    0,
  );

  const modelRows = useMemo(() => buildModelRows(buckets), [buckets]);
  const projectRows = useMemo(
    () => buildProjectRows(summary?.projects ?? []),
    [summary],
  );
  const dayRows = useMemo(
    () => daily.filter((day) => day.tokens > 0).reverse(),
    [daily],
  );
  const providers = PROVIDER_READING_ORDER;
  const providerCards = useMemo(
    () => buildProviderCards(buckets, summary?.sources ?? [], totals.tokens)
      .filter((card) => providers.includes(card.provider)),
    [buckets, summary, totals.tokens, providers],
  );
  const intensityDays = useMemo(() => daily.slice(-INTENSITY_DAYS), [daily]);
  const hourRows = useMemo(() => (detail ? buildHourRows(detail.slots, detail.hours) : []), [detail]);
  const peakHour = busiestHour(hourRows);
  const accountLabels = useMemo(
    () => new Map((overview?.profiles ?? []).map((profile) => [profile.profileId, profile.label])),
    [overview],
  );
  const rangeLabel = windowDays === LONGEST_WINDOW_DAYS ? "the last year" : `${windowDays} days`;
  const recentShown = summary?.recentSessions.slice(0, RECENT_SESSIONS_SHOWN) ?? [];

  return (
    <div
      data-usage-page
      className="usage-page"
      style={{
        position: "absolute",
        inset: 0,
        overflowY: "auto",
        background: "var(--bg)",
        color: "var(--ink)",
        fontFamily: "var(--font-sans)",
      }}
    >
      <div
        style={{
          maxWidth: 1080,
          margin: "0 auto",
          padding: "22px clamp(12px, 3cqw, 26px) 44px",
          display: "flex",
          flexDirection: "column",
          gap: 18,
        }}
      >
        <header
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <h1 style={{ fontSize: 22, fontWeight: 600, margin: 0 }}>Usage</h1>
            <span
              data-usage-range
              aria-live="polite"
              style={{ fontSize: 11, color: "var(--muted)" }}
            >
              {summary === null ? (targetDay ? formatDayLong(targetDay, new Date()) : formatDayRange(shownSince, shownUntil))
                : detail ? formatDayLong(detail.day, new Date()) : formatDayRange(shownSince, shownUntil)}
              {loading
                ? " · scanning…"
                : summary
                  ? ` · scanned ${formatUpdatedAt(summary.readAt)}`
                  : ""}
              {totals.hasUnpriced ? " · some models are unpriced" : ""}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Segmented
              label="Usage window"
              options={[
                { value: TODAY, label: "Today" },
                ...WINDOW_OPTIONS.map((option) => ({
                  value: String(option.days),
                  label: option.label,
                })),
              ]}
              value={targetDay === null ? String(windowDays) : targetDay === today ? TODAY : ""}
              onChange={(value) => {
                setDay(value === TODAY ? TODAY : null);
                if (value !== TODAY) setWindowDays(Number(value));
              }}
            />
            <RefreshButton onClick={refresh} busy={loading} />
          </div>
        </header>

        {targetDay !== null && (
          <DayPicker day={targetDay} today={today} earliest={earliestDay} rangeLabel={rangeLabel}
            onPick={pickDay} onBack={() => setDay(null)} />
        )}

        {!summary && targetDay === null && limits}

        {error !== null && (
          <div
            role="alert"
            style={{
              border:
                "1px solid color-mix(in oklch, var(--danger) 45%, transparent)",
              borderRadius: "var(--radius-surface)",
              padding: "8px 12px",
              fontSize: 12,
              color: "var(--ink-dim)",
            }}
          >
            Usage could not be scanned. {error}
          </div>
        )}

        {summary === null ? (
          <p
            style={{
              padding: "72px 0",
              textAlign: "center",
              fontSize: 12,
              color: "var(--muted)",
            }}
          >
            {error === null ? "Scanning transcripts…" : "Nothing to show."}
          </p>
        ) : (
          <div
            data-usage-body
            aria-busy={switching}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 18,
              opacity: switching ? 0.55 : 1,
              transition: "opacity var(--motion-fast) var(--ease-out)",
            }}
          >
            {totals.records === 0 && (detail === null || detail.limits.series.length === 0) ? (
              <>
                {detail === null && limits}
                <EmptyWindow summary={summary} day={detail?.day ?? null} limitsNote={detail && noLimitsText(detail)} windowDays={windowDays}
                  onShowLongest={() => { setDay(null); setWindowDays(LONGEST_WINDOW_DAYS); }} />
              </>
            ) : (
              <>
                <section data-usage-stats className="usage-summary">
                  <Stat label="Total tokens" value={formatTokens(totals.tokens)}
                    note={detail && totals.cachedInputTokens > 0
                      ? `${formatTokens(totals.tokens - totals.cachedInputTokens)} without cache reads`
                      : totals.cacheHitShare === null ? "Input and output" : formatPercent(totals.cacheHitShare) + " prompt cache hits"} />
                  <Stat label="Sessions" value={formatCount(detail?.sessionCount ?? sessionCount)}
                    note={detail ? "On this computer" : activeDays === 1 ? "1 active day" : activeDays + " active days"} />
                  <Stat label="API equivalent" value={costText(totals.costUsd, totals.unpricedRecords > 0)}
                    note={totals.unpricedRecords ? "Some prices unavailable" : "At model rates"} />
                  {detail ? (
                    <Stat label="Busiest hour" value={peakHour ? hourLabel(peakHour.slot) : "—"}
                      note={peakHour ? formatTokens(peakHour.tokens) + " tokens" : "No recorded tokens"} />
                  ) : (
                    <Stat label="Busiest day" value={peak ? formatDayShort(peak.day, false) : "—"}
                      note={peak ? formatTokens(peak.tokens) + " tokens" : "No recorded tokens"} />
                  )}
                </section>
                {detail ? (
                  <>
                    <UsageDayView detail={detail} rows={hourRows} metric={metric} onMetric={setMetric}
                      accountLabels={accountLabels} isToday={detail.day === today} />
                    {totals.records > 0 && <TokenMix totals={totals} />}
                  </>
                ) : <div className="usage-overview">
                  <section style={{ ...CARD, display: "grid", gap: 12 }}>
                    <div className="usage-spread">
                      <span><b>Daily usage</b> <small>Select a day to see its hours.</small></span>
                      <Segmented label="Chart metric" options={[
                        { value: "tokens", label: "Tokens" },
                        { value: "cost", label: "API value" },
                      ]} value={metric} onChange={(value) => setMetric(value as UsageMetric)} />
                    </div>
                    <DailyUsageChart days={days} byDay={byDay} metric={metric} onOpenDay={pickDay} />
                    <Legend providers={providerCards.filter(card => card.records > 0)} />
                  </section>
                  {limits}
                </div>}
                {totals.records > 0 && <section style={{ ...CARD, display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="usage-spread">
                    <div>
                      <b>Breakdown</b>
                      <div style={CARD_HINT}>
                        {breakdown === "agent" ? "Local history for each agent." : breakdown === "model"
                          ? "Every model that ran, costliest first."
                          : breakdown === "project"
                            ? "Every working directory the agents ran in, costliest first."
                            : detail ? sessionsHint(detail) : "Each day with activity, newest first. Select a day to see it by the hour."}
                      </div>
                    </div>
                    <Segmented
                      label="Breakdown grouping"
                      options={[
                        { value: "agent", label: "Agent" },
                        { value: "model", label: "Model" },
                        { value: "project", label: "Project" },
                        { value: "day", label: detail ? "Session" : "Day" },
                      ]}
                      value={breakdown}
                      onChange={(value) =>
                        setBreakdown(value as UsageBreakdown)
                      }
                    />
                  </div>
                  {breakdown === "agent" ? (
                    <AgentTable rows={providerCards} />
                  ) : breakdown === "model" ? (
                    <ModelTable rows={modelRows} />
                  ) : breakdown === "project" ? (
                    <ProjectTable rows={projectRows} />
                  ) : detail ? (
                    <SessionsTable rows={detail.recentSessions} day />
                  ) : (
                    <DayTable
                      onOpenDay={pickDay}
                      rows={dayRows}
                      providers={providers}
                      withYear={spansYears(shownSince, shownUntil)}
                    />
                  )}
                  <p style={NOTE}>
                    API equivalent uses reported costs or estimated model rates. Your subscription bill can differ.
                    {totals.unpricedRecords > 0 && " Missing rates are excluded. A plus sign marks a partial estimate."}
                  </p>
                </section>}
                {detail ? (
                  <>
                    <details className="usage-fold">
                      <summary>Hour by hour</summary>
                      <HourTable detail={detail} rows={hourRows} scroll={TableScroll} cell={CELL} num={NUM_CELL} head={HEAD_CELL} table={TABLE} />
                    </details>
                    <details className="usage-fold">
                      <summary>How this is worked out</summary>
                      <DayNotes detail={detail} />
                    </details>
                  </>
                ) : <>
                <details className="usage-fold">
                  <summary>Token mix and cache</summary>
                  <div className="usage-summary">
                    <Stat label="Active days" value={activeDays + " / " + days.length} />
                    <Stat label="Per active day" value={formatTokens(perActiveDay)} />
                    <Stat label="Cache hits" value={totals.cacheHitShare === null ? "—" : formatPercent(totals.cacheHitShare)} />
                    <Stat label="Cache saved" value={totals.unpricedRecords ? "—" : formatUsd(totals.cacheSavingsUsd)} />
                    <Stat label="Output tokens" value={formatTokens(totals.outputTokens)} />
                  </div>
                  <div className="usage-mix">
                    <IntensityGrid days={intensityDays} truncated={daily.length > intensityDays.length} />
                    <TokenMix totals={totals} />
                  </div>
                </details>
                <details className="usage-fold">
                  <summary>Recent sessions</summary>
                  <div>
                    <div style={CARD_HINT}>
                      {recentShown.length === 1
                        ? "The one session with activity in this window."
                        : `The last ${recentShown.length} sessions with activity in this window.`}
                    </div>
                  </div>
                  <SessionsTable rows={recentShown} />
                </details>
                </>}
              </>
            )}

            {forecastOn && (
              <details className="usage-fold">
                <summary>Forecast and weekly patterns</summary>
                <UsageForecastSection report={forecast.report} loading={forecast.loading} error={forecast.error} />
              </details>
            )}
            <details className="usage-fold" open={(totals.records === 0 && detail === null) || summary.sources.some(source => source.status === "error")}>
              <summary>Local sources</summary>
              <SourcesFooter summary={summary} providers={providers} />
            </details>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A window with no usage. A page of zeros and empty charts said the same thing
 * less clearly, and a 7-day window is often empty for someone who works in
 * bursts, so the longest window is one click away.
 */
function EmptyWindow({
  summary,
  day,
  limitsNote,
  windowDays,
  onShowLongest,
}: {
  summary: UsageSummary;
  /** Set when a single day is shown. */
  day: string | null;
  limitsNote: string | null;
  windowDays: number;
  onShowLongest: () => void;
}) {
  const anyTranscripts = summary.sources.some(
    (source) => source.status === "ok",
  );
  return (
    <section
      data-usage-empty
      style={{
        ...CARD,
        padding: "40px 24px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 10,
        textAlign: "center",
      }}
    >
      <div style={CARD_TITLE}>
        {day ? `No usage on ${formatDayLong(day, new Date())}` : `No usage between ${formatDayRange(summary.sinceDay, summary.untilDay)}`}
      </div>
      <div style={{ ...CARD_HINT, maxWidth: 460, lineHeight: 1.5 }}>
        {anyTranscripts
          ? day ? "No agent ran on this computer that day." : "No local agent history shows activity in this period."
          : "No agent history was found on this computer."}
        {limitsNote && ` ${limitsNote}`}
      </div>
      {anyTranscripts && day === null && windowDays < LONGEST_WINDOW_DAYS && (
        <button
          type="button"
          className="spark-btn"
          onClick={onShowLongest}
          style={{ marginTop: 4 }}
        >
          Show the last year
        </button>
      )}
    </section>
  );
}

function formatUpdatedAt(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  return new Date(parsed).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSessionTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (sameDay) return `Today ${time}`;
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

function sessionsHint({ sessionCount, recentSessions }: UsageDaySummary): string {
  const shown = recentSessions.length;
  return shown < sessionCount
    ? `The latest ${formatCount(shown)} of ${formatCount(sessionCount)} sessions active that day, with that day’s tokens.`
    : "Every session active that day, latest first, with that day’s tokens.";
}

function projectLabel(project: string): string {
  if (!project) return "No directory recorded";
  const trimmed = project.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div data-usage-stat={label}>
      <small>{label}</small>
      <strong>{value}</strong>
      {note && <small>{note}</small>}
    </div>
  );
}

function TokenMix({ totals }: { totals: SummaryTotals }) {
  const segments = [
    {
      key: "input",
      label: "New input",
      value: totals.uncachedInputTokens,
      fill: "var(--ink)",
    },
    {
      key: "output",
      label: "Output",
      value: totals.outputTokens,
      fill: "var(--accent)",
    },
    {
      key: "cache-read",
      label: "Cache read",
      value: totals.cachedInputTokens,
      fill: "color-mix(in oklab, var(--ink) 45%, transparent)",
    },
    {
      key: "cache-write",
      label: "Cache write",
      value: totals.cacheCreationTokens,
      fill: "color-mix(in oklab, var(--ink) 22%, transparent)",
    },
  ];
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  return (
    <section style={CARD}>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 12,
        }}
      >
        <div>
          <div style={CARD_TITLE}>Token mix</div>
          <div style={CARD_HINT}>
            Where the tokens went, across every provider.
          </div>
        </div>
        {totals.reasoningTokens > 0 && (
          <span
            style={{
              ...LABEL,
              padding: "3px 8px",
              borderRadius: 99,
              border: "1px solid var(--rule)",
              whiteSpace: "nowrap",
            }}
          >
            {formatTokens(totals.reasoningTokens)} reasoning
          </span>
        )}
      </div>
      <div
        role="img"
        aria-label={`Token mix: ${segments
          .map(
            (segment) =>
              `${segment.label} ${total > 0 ? formatShare(segment.value / total) : "0%"}`,
          )
          .join(", ")}`}
        style={{
          display: "flex",
          height: 10,
          borderRadius: 99,
          overflow: "hidden",
          background: "color-mix(in oklab, var(--ink) 5%, transparent)",
        }}
      >
        {total > 0 &&
          segments.map((segment) =>
            segment.value > 0 ? (
              <span
                key={segment.key}
                title={`${segment.label}: ${formatTokens(segment.value)}`}
                style={{
                  width: `${(segment.value / total) * 100}%`,
                  background: segment.fill,
                }}
              />
            ) : null,
          )}
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: "8px 14px",
          marginTop: 12,
          fontSize: 11,
        }}
      >
        {segments.map((segment) => (
          <div
            key={segment.key}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              whiteSpace: "nowrap",
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                color: "var(--ink-dim)",
              }}
            >
              <span
                aria-hidden
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 2,
                  background: segment.fill,
                  flex: "0 0 7px",
                }}
              />
              {segment.label}
            </span>
            <span style={{ ...MONO, color: "var(--ink-dim)" }}>
              {formatTokens(segment.value)}
              <span style={{ color: "var(--muted)", marginLeft: 6 }}>
                {total > 0 ? formatShare(segment.value / total) : "0%"}
              </span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function AgentTable({ rows }: { rows: ProviderCardData[] }) {
  return (
    <TableScroll>
      <table style={TABLE} className="usage-agents">
        <thead>
          <tr>{["Agent", "Most used model", "Sessions", "Tokens", "API value"].map((label, index) => (
            <th key={label} style={{ ...HEAD_CELL, textAlign: index < 2 ? "left" : "right" }}>{label}</th>
          ))}</tr>
        </thead>
        <tbody>
          {rows.map(row => {
            const empty = row.source?.status === "error" ? "Couldn’t read history"
              : row.source?.status === "ok" ? "No activity in range" : "No local history";
            return (
              <tr key={row.provider}>
                <td style={CELL}><span className="usage-identity">
                  <span aria-hidden style={{ display: "flex", color: PROVIDER_COLOR[row.provider] }}><ProviderMark provider={row.provider} size={15} /></span>{PROVIDER_LABEL[row.provider]}
                </span></td>
                <td style={{ ...CELL, color: "var(--muted)" }}>{row.topModel ?? empty}</td>
                <td style={NUM_CELL}>{row.sessions ? formatCount(row.sessions) : "—"}</td>
                <td style={NUM_CELL}>{row.records ? formatTokens(row.tokens) : "—"}</td>
                <td style={NUM_CELL}>{row.records ? costText(row.costUsd, row.hasUnpriced) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableScroll>
  );
}

/* ── Tables ──────────────────────────────────────────────────────────────── */

// Cells never wrap: a model id or project name broken over two lines reads as
// two values. A table wider than a narrow pane scrolls inside TableScroll.
const CELL: React.CSSProperties = {
  padding: "9px 8px",
  borderBottom: "1px solid var(--rule-soft)",
  fontSize: 12,
  whiteSpace: "nowrap",
};
const NUM_CELL: React.CSSProperties = {
  ...CELL,
  ...MONO,
  textAlign: "right",
  color: "var(--ink-dim)",
};
const HEAD_CELL: React.CSSProperties = {
  ...LABEL,
  padding: "0 8px 6px",
  borderBottom: "1px solid var(--rule)",
  fontWeight: 400,
  textAlign: "left",
  whiteSpace: "nowrap",
};

const TABLE: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
};

function TableScroll({ children }: { children: React.ReactNode }) {
  return (
    <div data-usage-table style={{ overflowX: "auto", minWidth: 0 }}>
      {children}
    </div>
  );
}

function ModelTable({ rows }: { rows: ModelRow[] }) {
  if (rows.length === 0) return <EmptyRow />;
  return (
    <TableScroll>
      <table style={TABLE}>
        <thead>
          <tr>
            <th style={HEAD_CELL}>Model</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Input</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Cache read</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Cache write</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Output</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>API value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.provider}:${row.model}`} className="usage-row">
              <td style={CELL}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <ProviderBadge provider={row.provider} />
                  <span style={MONO}>{row.model}</span>
                  {row.unpriced && <UnpricedBadge />}
                </span>
              </td>
              <td style={NUM_CELL}>{formatTokens(row.uncachedInputTokens)}</td>
              <td style={NUM_CELL}>{formatTokens(row.cachedInputTokens)}</td>
              <td style={NUM_CELL}>{formatTokens(row.cacheCreationTokens)}</td>
              <td style={NUM_CELL}>{formatTokens(row.outputTokens)}</td>
              <td style={{ ...NUM_CELL, color: "var(--ink)" }}>
                {costText(row.costUsd, row.unpriced)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function ProjectTable({ rows }: { rows: ProjectRow[] }) {
  if (rows.length === 0) return <EmptyRow />;
  return (
    <TableScroll>
      <table style={TABLE}>
        <thead>
          <tr>
            <th style={HEAD_CELL}>Project</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Sessions</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Turns</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Tokens</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>API value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="usage-row">
              <td style={CELL} title={row.project || undefined}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    minWidth: 0,
                  }}
                >
                  <span style={{ display: "inline-flex", gap: 3 }}>
                    {row.providers.map((provider) => (
                      <ProviderBadge key={provider} provider={provider} />
                    ))}
                  </span>
                  <span
                    style={{
                      color: row.project ? "var(--ink)" : "var(--muted)",
                    }}
                  >
                    {projectLabel(row.project)}
                  </span>
                  {row.project && (
                    <span
                      style={{
                        ...MONO,
                        fontSize: 10,
                        color: "var(--muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        maxWidth: 320,
                      }}
                    >
                      {row.project}
                    </span>
                  )}
                  {row.unpriced && <UnpricedBadge />}
                </span>
              </td>
              <td style={NUM_CELL}>{formatCount(row.sessions)}</td>
              <td style={NUM_CELL}>{formatCount(row.records)}</td>
              <td style={NUM_CELL}>{formatTokens(row.tokens)}</td>
              <td style={{ ...NUM_CELL, color: "var(--ink)" }}>
                {costText(row.costUsd, row.unpriced)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function DayTable({
  rows,
  providers,
  withYear,
  onOpenDay,
}: {
  onOpenDay: (day: string) => void;
  rows: DayTotals[];
  providers: readonly UsageProviderKind[];
  withYear: boolean;
}) {
  if (rows.length === 0) return <EmptyRow />;
  return (
    <TableScroll>
      <table style={TABLE}>
        <thead>
          <tr>
            <th style={HEAD_CELL}>Day</th>
            {providers.map((provider) => (
              <th key={provider} style={{ ...HEAD_CELL, textAlign: "right" }}>
                {PROVIDER_LABEL[provider]}
              </th>
            ))}
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Total</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Tokens</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.day} className="usage-row">
              <td style={{ ...CELL, ...MONO }}>
                <button type="button" className="usage-day-link" title="Show this day by the hour"
                  onClick={() => onOpenDay(row.day)}>{formatDayShort(row.day, withYear)}</button>
              </td>
              {providers.map((provider) => (
                <td key={provider} style={NUM_CELL}>
                  {row.byProvider.has(provider) ? costText(row.byProvider.get(provider)!.costUsd, row.byProvider.get(provider)!.hasUnpriced) : "—"}
                </td>
              ))}
              <td style={{ ...NUM_CELL, color: "var(--ink)" }}>
                {costText(row.costUsd, row.hasUnpriced)}
              </td>
              <td style={NUM_CELL}>{formatTokens(row.tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function SessionsTable({ rows, day = false }: { rows: UsageSessionRow[]; day?: boolean }) {
  if (rows.length === 0) return <EmptyRow />;
  return (
    <TableScroll>
      <table style={TABLE}>
        <thead>
          <tr>
            <th style={HEAD_CELL}>{day ? "Active" : "Last active"}</th>
            <th style={HEAD_CELL}>Project</th>
            <th style={HEAD_CELL}>Model</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Turns</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Input</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Output</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>Cache</th>
            <th style={{ ...HEAD_CELL, textAlign: "right" }}>API value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.provider}:${row.sessionId}`} className="usage-row">
              <td style={{ ...CELL, ...MONO, color: "var(--muted)" }}>
                {day ? `${clockLabel(row.firstMs)} to ${clockLabel(row.lastMs)}` : formatSessionTime(row.lastMs)}
              </td>
              <td style={CELL} title={row.project || row.sessionId}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <ProviderBadge provider={row.provider} />
                  <span
                    style={{
                      color: row.project ? "var(--ink)" : "var(--muted)",
                    }}
                  >
                    {projectLabel(row.project)}
                  </span>
                  {row.hasUnpriced && <UnpricedBadge />}
                </span>
              </td>
              <td style={{ ...CELL, ...MONO, color: "var(--ink-dim)" }}>
                {row.model || "Unknown"}
              </td>
              <td style={NUM_CELL}>{formatCount(row.records)}</td>
              <td style={NUM_CELL}>
                {formatTokens(row.totals.uncachedInputTokens)}
              </td>
              <td style={NUM_CELL}>{formatTokens(row.totals.outputTokens)}</td>
              <td style={NUM_CELL}>
                {formatTokens(
                  row.totals.cachedInputTokens + row.totals.cacheCreationTokens,
                )}
              </td>
              <td style={{ ...NUM_CELL, color: "var(--ink)" }}>
                {costText(row.costUsd, row.hasUnpriced)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function EmptyRow() {
  return (
    <p
      style={{
        padding: "28px 0",
        textAlign: "center",
        fontSize: 12,
        color: "var(--muted)",
      }}
    >
      No usage in this window.
    </p>
  );
}

/* ── Sources ─────────────────────────────────────────────────────────────── */

const SOURCE_DOT: Record<string, string> = {
  ok: "var(--ok)",
  missing: "var(--muted-2)",
  error: "var(--danger)",
};

function SourcesFooter({ summary, providers }: { summary: UsageSummary; providers: readonly UsageProviderKind[] }) {
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 7 }}>
      <span style={LABEL}>Sources</span>
      {summary.sources.filter((source) => providers.includes(source.provider)).map((source) => (
        <div
          key={`${source.provider}:${source.dir}`}
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 8,
            ...MONO,
            fontSize: 10,
            color: "var(--muted)",
          }}
        >
          <span
            aria-hidden
            title={source.status}
            style={{
              width: 5,
              height: 5,
              borderRadius: "50%",
              flex: "0 0 5px",
              background: SOURCE_DOT[source.status] ?? "var(--muted-2)",
            }}
          />
          <span style={{ color: "var(--ink-dim)", minWidth: 78 }}>
            {PROVIDER_LABEL[source.provider]}
          </span>
          <span style={{ overflowWrap: "anywhere" }}>{source.dir || "—"}</span>
          {source.status === "ok" ? (
            <span>
              {formatCount(source.scannedFiles)}{" "}
              {source.scannedFiles === 1 ? "file" : "files"} ·{" "}
              {formatCount(source.distinctSessions)}{" "}
              {source.distinctSessions === 1 ? "session" : "sessions"}
              {source.message ? ` · ${source.message}` : ""}
            </span>
          ) : (
            <span
              style={{
                color:
                  source.status === "error" ? "var(--danger)" : "var(--muted)",
              }}
            >
              {source.message ?? source.status}
            </span>
          )}
        </div>
      ))}
      <span style={{ ...MONO, fontSize: 10, color: "var(--muted)" }}>
        Scanned locally in {(summary.scanDurationMs / 1000).toFixed(1)}s
      </span>
    </section>
  );
}

/* ── Small pieces ────────────────────────────────────────────────────────── */

function RefreshButton({
  onClick,
  busy,
}: {
  onClick: () => void;
  busy: boolean;
}) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={busy ? "Scanning transcripts…" : "Rescan transcripts"}
      aria-label="Rescan transcripts"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        appearance: "none",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 24,
        height: 24,
        padding: 0,
        border: "none",
        borderRadius: 99,
        background: hover && !busy ? "var(--hover)" : "transparent",
        color: busy ? "var(--muted-2)" : hover ? "var(--ink)" : "var(--muted)",
        cursor: "default",
        transition:
          "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 14 14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        style={
          busy ? { animation: "spark-spin 1s linear infinite" } : undefined
        }
      >
        <path d="M12 7a5 5 0 1 1-1.6-3.66" />
        <path d="M12.2 1.9v2.6H9.6" />
      </svg>
    </button>
  );
}

function Legend({ providers }: { providers: ProviderCardData[] }) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "4px 14px",
      }}
    >
      {providers.map(({ provider }) => (
        <span
          key={provider}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontSize: 11,
            color: "var(--ink-dim)",
            whiteSpace: "nowrap",
          }}
        >
          <span
            aria-hidden
            style={{ display: "flex", color: PROVIDER_COLOR[provider] }}
          >
            <ProviderMark provider={provider} size={11} />
          </span>
          {PROVIDER_LABEL[provider]}
        </span>
      ))}
    </div>
  );
}

function UnpricedBadge() {
  return (
    <span
      title="At least one request has no recorded cost or known model price."
      style={{
        ...LABEL,
        fontSize: 9,
        padding: "1px 5px",
        borderRadius: 99,
        border: "1px solid color-mix(in oklch, var(--warn) 40%, transparent)",
        color: "var(--warn)",
      }}
    >
      unpriced
    </span>
  );
}
