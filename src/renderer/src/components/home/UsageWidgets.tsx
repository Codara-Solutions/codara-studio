import { useCallback, useMemo } from "react";
import type { HomeWidget } from "@shared/home-layout";
import { busiestDay, PROVIDER_ORDER, type DayTotals } from "../usage/usage-derive";
import { formatDayShort, formatTokens } from "../usage/usage-format";
import { costText, niceScale, PROVIDER_COLOR, PROVIDER_LABEL } from "../usage/usage-look";
import { Card, Quiet } from "./card";
import { Dither, lit, type Field } from "./dither";
import { SMALL_WEEKS, useSharedUsage, WIDE_WEEKS } from "./feeds";

const weekday = (day: string) => new Date(`${day}T12:00:00`).getDay();
const month = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { month: "short" });

/** The same steps as the Usage page's intensity grid. */
function level(tokens: number, peak: number): number {
  if (tokens <= 0 || peak <= 0) return 0;
  return Math.min(4, Math.ceil(tokens / peak * 4));
}

export function ActivityWidget({ item }: { item: HomeWidget }) {
  const feed = useSharedUsage();
  const weeks = item.size === "wide" ? WIDE_WEEKS : SMALL_WEEKS;
  const shown = useMemo(() => {
    const all = feed?.days ?? [];
    // Whole weeks, Sunday first, with the running week last.
    const today = all[all.length - 1];
    return today ? all.slice(-((weeks - 1) * 7 + weekday(today.day) + 1)) : [];
  }, [feed?.days, weeks]);
  const peak = busiestDay(shown);
  const tokens = shown.reduce((sum, day) => sum + day.tokens, 0);
  const months = shown.flatMap((day, index) => (weekday(day.day) === 0 && Number(day.day.slice(8)) <= 7 ? [{ label: month(day.day), column: index / 7 | 0 }] : []))
    .filter(({ column }) => column < weeks - 1);
  return <Card icon="activity" title="Activity" note={feed?.days ? `${formatTokens(tokens)} tokens` : undefined}>
    {!feed?.days ? <Quiet retry={feed?.error ? feed.retry : undefined}>{feed?.error ? "Could not read your activity." : "Reading your activity…"}</Quiet> : (
      <div className="home-activity" style={{ "--weeks": weeks } as React.CSSProperties} role="img"
        aria-label={peak ? `Tokens per day over ${weeks} weeks, busiest ${formatDayShort(peak.day)} with ${formatTokens(peak.tokens)}` : `No tokens in the last ${weeks} weeks`}>
        <div className="home-activity-months" aria-hidden>{months.map(({ label, column }) => <span key={column} style={{ gridColumnStart: column + 1 }}>{label}</span>)}</div>
        <div className="home-activity-days" aria-hidden><span>Mon</span><span>Wed</span><span>Fri</span></div>
        <div className="home-activity-grid">
          {shown.map((day) => <i key={day.day} data-level={level(day.tokens, peak?.tokens ?? 0)}
            title={`${formatDayShort(day.day)}: ${formatTokens(day.tokens)} tokens`} />)}
        </div>
      </div>
    )}
  </Card>;
}

const DAYS = 30;

function UsageChart({ days }: { days: DayTotals[] }) {
  const providers = useMemo(() => PROVIDER_ORDER.filter((provider) => days.some((day) => (day.byProvider.get(provider)?.tokens ?? 0) > 0)), [days]);
  const { max, ticks } = niceScale(days.reduce((most, day) => Math.max(most, day.tokens), 0), 3);
  const draw = useCallback((field: Field) => {
    if (max <= 0) return;
    const { width, height } = field;
    const scale = (height - 1) / max;
    let before: number[] = [];
    for (let x = 0; x < width; x += 1) {
      // A line from day to day: each day's own value sits in its middle.
      const at = Math.min(days.length - 1, Math.max(0, (x + 0.5) / width * days.length - 0.5));
      const from = days[Math.floor(at)];
      const to = days[Math.ceil(at)];
      let base = height;
      let sum = 0;
      const tops: number[] = [];
      providers.forEach((provider, tone) => {
        const tokens = from.byProvider.get(provider)?.tokens ?? 0;
        sum += tokens + ((to.byProvider.get(provider)?.tokens ?? 0) - tokens) * (at % 1);
        const top = Math.round(height - sum * scale);
        const tall = base - top;
        for (let y = top; y < base; y += 1) {
          if (lit(x, y, 0.86 * (1 - (y - top) / Math.max(1, tall)) + 0.12)) field.put(x, y, tone, 0.9);
        }
        if (tall > 0) {
          const last = before[tone] ?? top;
          for (let y = Math.min(top, last); y <= Math.min(height - 1, Math.max(top, last)); y += 1) field.put(x, y, tone);
        }
        tops.push(top);
        base = top;
      });
      before = tops;
    }
  }, [days, providers, max]);
  const marks = [0, Math.floor(days.length / 2), days.length - 1];
  return <div className="home-usage">
    <div className="home-usage-scale" aria-hidden>{[...ticks].reverse().map((tick) => <span key={tick} style={{ bottom: `${tick / (max || 1) * 100}%` }}>{formatTokens(tick)}</span>)}</div>
    <div className="home-chart" role="img" aria-label={`Tokens per day over ${days.length} days, ${providers.map((id) => PROVIDER_LABEL[id]).join(" and ")}`}>
      <Dither tones={providers.length ? providers.map((provider) => PROVIDER_COLOR[provider]) : ["var(--muted)"]} draw={draw} />
      <div className="home-usage-days" aria-hidden>{days.map((day) => <i key={day.day}
        title={`${formatDayShort(day.day)}: ${formatTokens(day.tokens)} tokens, ${costText(day.costUsd, day.hasUnpriced)}`} />)}</div>
    </div>
    <div className="home-axis" aria-hidden>{marks.map((index) => <span key={index} data-end={index === days.length - 1 || undefined}
      style={{ left: `${(index + 0.5) / days.length * 100}%` }}>{formatDayShort(days[index].day)}</span>)}</div>
    <div className="home-legend">{[...providers].reverse().map((provider) => <span key={provider}><i style={{ background: PROVIDER_COLOR[provider] }} />
      {PROVIDER_LABEL[provider]} <b>{formatTokens(days.reduce((sum, day) => sum + (day.byProvider.get(provider)?.tokens ?? 0), 0))}</b></span>)}</div>
  </div>;
}

export function UsageWidget() {
  const feed = useSharedUsage();
  const days = useMemo(() => feed?.days?.slice(-DAYS) ?? [], [feed?.days]);
  const thisMonth = days[days.length - 1]?.day.slice(0, 7);
  const spent = (feed?.days ?? []).filter((day) => day.day.startsWith(thisMonth ?? "?"));
  const cost = spent.reduce((sum, day) => sum + day.costUsd, 0);
  return <Card icon="usage" title="Usage" note={feed?.days ? (
    <span title="What these tokens cost at API prices, not a bill">{costText(cost, spent.some((day) => day.hasUnpriced))} this month</span>
  ) : undefined}>
    {!feed?.days ? <Quiet retry={feed?.error ? feed.retry : undefined}>{feed?.error ? "Could not read your usage." : "Reading your usage…"}</Quiet>
      : days.some((day) => day.tokens > 0) ? <UsageChart days={days} /> : <Quiet>Nothing used in the last {DAYS} days. Your tokens per day show here.</Quiet>}
  </Card>;
}
