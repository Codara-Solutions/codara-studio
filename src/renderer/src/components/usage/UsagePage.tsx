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
import { DAY_PATTERN } from "@shared/usage-day";
import Segmented from "./Segmented";
import { useSubscriptionUsage } from "../SubscriptionUsage";
import { LiveLimits } from "./LiveLimits";
import { useAntigravityQuota } from "./useAntigravityQuota";
import DailyUsageChart from "./DailyUsageChart";
import DayPicker from "./DayPicker";
import UsageDayView from "./UsageDayView";
import { buildHourRows, busiestHour, clockLabel, formatDayLong, hourLabel, noLimitsText } from "./usage-day-derive";
import "./usage-page.css";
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
  formatUsdShort,
  spansYears,
} from "./usage-format";
import { LABEL, MONO, MARK_COLOR, PROVIDER_COLOR, PROVIDER_LABEL, ProviderMark, costText, type UsageMetric } from "./usage-look";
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
      style={{ display: "flex", color: MARK_COLOR[provider] }}
    >
      <ProviderMark provider={provider} size={size} />
      <span className="spark-sr-only">{PROVIDER_LABEL[provider]}</span>
    </span>
  );
}

type UsageBreakdown = "model" | "project" | "day" | "session";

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
  const { overview, loading: limitsLoading, error: limitsError, load: loadLimits } = useSubscriptionUsage();
  const { account, refresh: refreshQuota } = useAntigravityQuota();
  const limits = <LiveLimits overview={overview} account={account}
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
    return saved === "project" || saved === "day" || saved === "session" ? saved : "model";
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
  const agents = useMemo(
    () => buildProviderCards(buckets, summary?.sources ?? [], totals.tokens).filter((card) => card.records > 0),
    [buckets, summary, totals.tokens],
  );
  const hourRows = useMemo(() => (detail ? buildHourRows(detail.slots, detail.hours) : []), [detail]);
  const peakHour = busiestHour(hourRows);
  const accountLabels = useMemo(
    () => new Map((overview?.profiles ?? []).map((profile) => [profile.profileId, profile.label])),
    [overview],
  );
  const rangeLabel = windowDays === LONGEST_WINDOW_DAYS ? "the last year" : `${windowDays} days`;
  const recentShown = summary?.recentSessions.slice(0, RECENT_SESSIONS_SHOWN) ?? [];
  const sessions = detail?.sessionCount ?? sessionCount;
  // A single day has no days to list: its sessions take their place.
  const grouping = detail && breakdown === "day" ? "session" : breakdown;

  const side = (
    <div className="usage-side">
      <div className="usage-headline" data-usage-stat={metric === "cost" ? "API equivalent" : "Total tokens"}>
        <small>{metric === "cost" ? "API equivalent" : "Total tokens"}</small>
        <strong>{metric === "cost" ? shortCost(totals.costUsd, totals.unpricedRecords > 0) : formatTokens(totals.tokens)}</strong>
        <small>
          {metric === "cost" ? "Estimate, not your bill"
            : totals.cachedInputTokens > 0 ? `${formatTokens(totals.tokens - totals.cachedInputTokens)} without cache reads` : "Input and output"}
        </small>
      </div>
      <AgentShares rows={agents} metric={metric} costUsd={totals.costUsd} />
      {agents.length === 0 && <small>No agent ran on this computer{detail?.day === today ? " yet today" : " that day"}.</small>}
      {detail && detail.studioTokens > 0 && (
        <small>Cora used {formatTokens(detail.studioTokens)} more in Studio, not counted here.</small>
      )}
    </div>
  );
  const facts = totals.records > 0 && (
    <>
      <div className="usage-facts">
        {metric === "cost"
          ? <Stat label="Total tokens" value={formatTokens(totals.tokens)} note="Input and output" />
          : <Stat label="API equivalent" value={costText(totals.costUsd, totals.unpricedRecords > 0)}
            note={totals.unpricedRecords ? "Some prices unavailable" : "Estimate, not your bill"} />}
        <Stat label="Sessions" value={formatCount(sessions)} note="On this computer" />
        {detail
          ? <Stat label="Busiest hour" value={peakHour ? hourLabel(peakHour.slot) : "—"} note={peakHour ? `${formatTokens(peakHour.tokens)} tokens` : ""} />
          : <Stat label="Busiest day" value={peak ? formatDayShort(peak.day, false) : "—"} note={peak ? `${formatTokens(peak.tokens)} tokens` : ""} />}
        {!detail && <Stat label="Active days" value={`${activeDays} / ${days.length}`} note={`${formatTokens(perActiveDay)} per active day`} />}
        <Stat label="Cache hits" value={totals.cacheHitShare === null ? "—" : formatPercent(totals.cacheHitShare)}
          note={totals.unpricedRecords || totals.cacheSavingsUsd <= 0 ? "Of prompt tokens" : `Saved ${formatUsd(totals.cacheSavingsUsd)}`} />
      </div>
      <TokenMix totals={totals} />
    </>
  );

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
          gap: 14,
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
              {loading ? " · scanning…" : summary && (
                <> · <span title={foldersText(summary)}>scanned {formatUpdatedAt(summary.readAt)}</span></>
              )}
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
              gap: 14,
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
                {detail ? (
                  <UsageDayView detail={detail} rows={hourRows} metric={metric} onMetric={setMetric}
                    accountLabels={accountLabels} isToday={detail.day === today} side={side} facts={facts} />
                ) : (
                  <>
                    <section className="usage-card" data-usage-stats>
                      <div className="usage-split">
                        {side}
                        <div className="usage-main">
                          <div className="usage-spread">
                            <h2>{metric === "cost" ? "API value by day" : "Tokens by day"}</h2>
                            <Segmented label="Chart metric" options={[
                              { value: "tokens", label: "Tokens" },
                              { value: "cost", label: "API value" },
                            ]} value={metric} onChange={(value) => setMetric(value as UsageMetric)} />
                          </div>
                          <DailyUsageChart days={days} byDay={byDay} metric={metric} onOpenDay={pickDay} />
                        </div>
                      </div>
                      {facts}
                    </section>
                    {limits}
                  </>
                )}
                {totals.records > 0 && <section className="usage-card">
                  <div className="usage-spread">
                    <h2>Breakdown</h2>
                    <Segmented
                      label="Breakdown grouping"
                      options={[
                        { value: "model", label: "Model" },
                        { value: "project", label: "Project" },
                        ...(detail ? [] : [{ value: "day", label: "Day" }]),
                        { value: "session", label: "Session" },
                      ]}
                      value={grouping}
                      onChange={(value) =>
                        setBreakdown(value as UsageBreakdown)
                      }
                    />
                  </div>
                  {grouping === "model" ? (
                    <ModelTable rows={modelRows} />
                  ) : grouping === "project" ? (
                    <ProjectTable rows={projectRows} />
                  ) : grouping === "session" ? (
                    <SessionsTable rows={detail?.recentSessions ?? recentShown} day={detail !== null} />
                  ) : (
                    <DayTable
                      onOpenDay={pickDay}
                      rows={dayRows}
                      providers={agents.map((agent) => agent.provider)}
                      withYear={spansYears(shownSince, shownUntil)}
                    />
                  )}
                  {grouping === "session" && (detail?.recentSessions ?? recentShown).length < sessions && (
                    <small>The latest {formatCount((detail?.recentSessions ?? recentShown).length)} of {formatCount(sessions)} sessions.</small>
                  )}
                  {totals.unpricedRecords > 0 && <small>Models without a known price are left out of API value. A plus sign marks a partial estimate.</small>}
                </section>}
              </>
            )}

            <SourceProblems summary={summary} />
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
      className="usage-card usage-empty"
    >
      <h2>
        {day ? `No usage on ${formatDayLong(day, new Date())}` : `No usage between ${formatDayRange(summary.sinceDay, summary.untilDay)}`}
      </h2>
      <small>
        {anyTranscripts
          ? day ? "No agent ran on this computer that day." : "No local agent history shows activity in this period."
          : "No agent history was found on this computer."}
        {limitsNote && ` ${limitsNote}`}
      </small>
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

function projectLabel(project: string): string {
  if (!project) return "No directory recorded";
  const trimmed = project.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/** costText for the narrow column, where a long amount would not fit. */
function shortCost(cost: number, partial = false): string {
  return cost < 1000 ? costText(cost, partial) : formatUsdShort(cost) + (partial ? "+" : "");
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
  const share = (value: number) => (total > 0 ? formatShare(value / total) : "0%");
  return (
    <div className="usage-mix">
      <div className="usage-mix-bar" role="img"
        aria-label={`Token mix: ${segments.map((segment) => `${segment.label} ${share(segment.value)}`).join(", ")}`}>
        {segments.map((segment) => segment.value > 0 && (
          <span key={segment.key} style={{ width: `${(segment.value / total) * 100}%`, background: segment.fill }} />
        ))}
      </div>
      <div className="usage-mix-key">
        {segments.map((segment) => (
          <span key={segment.key} data-usage-mix={segment.label}
            title={segment.key === "output" && totals.reasoningTokens > 0 ? `${formatTokens(totals.reasoningTokens)} of it reasoning` : undefined}>
            <i aria-hidden style={{ background: segment.fill }} />
            {segment.label} <b>{formatTokens(segment.value)}</b> {share(segment.value)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Each agent's part of the total, largest first. Also the chart's key. */
function AgentShares({ rows, metric, costUsd }: { rows: ProviderCardData[]; metric: UsageMetric; costUsd: number }) {
  const shareOf = (row: ProviderCardData) => (metric === "cost" ? (costUsd > 0 ? row.costUsd / costUsd : 0) : row.share);
  return (
    <ul className="usage-agents">
      {[...rows].sort((a, b) => shareOf(b) - shareOf(a)).map((row) => (
        <li key={row.provider} data-usage-agent={row.provider}>
          <div className="usage-spread">
            <span className="usage-identity">
              <i aria-hidden style={{ display: "flex", color: MARK_COLOR[row.provider] }}><ProviderMark provider={row.provider} size={13} /></i>
              <span className="usage-agent-name">{PROVIDER_LABEL[row.provider]}</span>
            </span>
            <span className="usage-agent-value">
              {metric === "cost" ? shortCost(row.costUsd, row.hasUnpriced) : formatTokens(row.tokens)}
              <small>{formatShare(shareOf(row))}</small>
            </span>
          </div>
          <div aria-hidden className="usage-share"><span style={{ width: `${shareOf(row) * 100}%`, background: PROVIDER_COLOR[row.provider] }} /></div>
        </li>
      ))}
    </ul>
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

/** Where the figures were read from. */
function foldersText(summary: UsageSummary): string {
  return summary.sources
    .filter((source) => source.status === "ok")
    .map((source) => `${PROVIDER_LABEL[source.provider]}: ${source.dir}`)
    .join("\n");
}

/** Histories that could not be read in full: the figures above miss them. */
function SourceProblems({ summary }: { summary: UsageSummary }) {
  const problems = summary.sources.filter((source) =>
    PROVIDER_READING_ORDER.includes(source.provider) && (source.status === "error" || (source.status === "ok" && source.message)));
  if (problems.length === 0) return null;
  return (
    <div className="usage-problems" role="status" data-usage-problems>
      {problems.map((source) => (
        <p key={`${source.provider}:${source.dir}`}>
          {PROVIDER_LABEL[source.provider]}: {source.status === "error" ? "its history could not be read. " : ""}{source.message}
          {source.dir && <small> {source.dir}</small>}
        </p>
      ))}
    </div>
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
