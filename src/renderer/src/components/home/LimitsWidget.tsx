import { useCallback, useContext, useState } from "react";
import type { HomeLimitProvider, HomeWidget } from "@shared/home-layout";
import { formatClock } from "../usage/format-clock";
import type { GlanceLimit } from "../usage/usage-glance";
import { PROVIDER_COLOR } from "../usage/usage-look";
import { RuntimeMark } from "../BrandMarks";
import { Card, Figure, Quiet } from "./card";
import { LimitsContext, useLimitWeek } from "./feeds";
import { dayMarks, seriesFor, weekColumns } from "./limit-chart";
import { column, Lights, rowsFor, type Panel } from "./lights";

export const LIMIT_NAMES: Record<HomeLimitProvider, string> = {
  anthropic: "Claude", "openai-codex": "Codex", xai: "Grok", antigravity: "Antigravity",
};
const COLOR: Record<HomeLimitProvider, string> = {
  anthropic: PROVIDER_COLOR.claude, "openai-codex": PROVIDER_COLOR.codex, xai: PROVIDER_COLOR.grok, antigravity: PROVIDER_COLOR.antigravity,
};
// The status bar's marks: ChatGPT's and Grok's are monochrome logos.
const MARK = {
  anthropic: { runtime: "claude", color: "var(--agent-claude)" }, "openai-codex": { runtime: "codex", color: "var(--ink)" },
  xai: { runtime: "grok", color: "var(--ink)" }, antigravity: { runtime: "antigravity", color: "var(--agent-antigravity)" },
} as const satisfies Record<HomeLimitProvider, unknown>;
const SHOWN = "codara.home.limit.";

function savedLimit(provider: string): string | null {
  try {
    return window.localStorage.getItem(SHOWN + provider);
  } catch {
    return null;
  }
}

const left = (limit: GlanceLimit) => `${Math.round(100 - limit.usedPercent)}%`;

function Week({ provider, limit }: { provider: HomeLimitProvider; limit: GlanceLimit }) {
  const { week, failed } = useLimitWeek();
  const series = week ? seriesFor(week.series, provider, limit.windowId) : undefined;
  const draw = useCallback((panel: Panel) => {
    if (!week) return;
    // What came before the last reset is over: it stays dimmer.
    const reset = series?.resets.length ? Math.max(...series.resets) : week.fromMs;
    const current = Math.floor((reset - week.fromMs) / (week.toMs - week.fromMs) * panel.width);
    weekColumns(series, week.fromMs, week.toMs, panel.width).forEach((value, x) => {
      if (value !== null) column(panel, x, 0, rowsFor(value / 100, panel.height), x < current ? 1 : 0);
    });
  }, [week, series]);
  if (!week) return <div className="home-chart">{failed && <Quiet>Could not read the past week.</Quiet>}</div>;
  if (!series) return <div className="home-chart is-empty"><Quiet>Studio draws the week as it reads this limit.</Quiet></div>;
  const color = COLOR[provider];
  const span = week.toMs - week.fromMs;
  // A 5-hour limit resets too often to name each one.
  const resets = series.resets.length;
  return <>
    <div className="home-chart" role="img"
      aria-label={`${limit.title} limit over the past 7 days: ${left(limit)} left now, ${resets === 0 ? "no resets" : resets === 1 ? "1 reset" : `${resets} resets`}`}>
      <Lights tones={[color, `color-mix(in oklab, ${color} 66%, var(--bg))`]} draw={draw} />
      {series.resets.map((at) => <i key={at} className="home-reset" style={{ left: `${(at - week.fromMs) / span * 100}%` }}
        title={`Reset ${new Date(at).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })}`} />)}
    </div>
    <div className="home-axis" aria-hidden>
      {dayMarks(week.fromMs, week.toMs).filter(({ at }) => at < 0.83).map(({ at, label }) => <span key={at} style={{ left: `${at * 100}%` }}>{label}</span>)}
      <b>NOW</b>
    </div>
  </>;
}

export default function LimitsWidget({ item }: { item: HomeWidget }) {
  const provider = item.settings?.provider ?? "anthropic";
  const feed = useContext(LimitsContext);
  const entry = feed.providers.find((candidate) => candidate.provider === provider);
  const [picked, setPicked] = useState(() => savedLimit(provider));
  const limits = entry?.limits ?? [];
  const shown = limits.find((limit) => limit.windowId === picked) ?? [...limits].reverse().find((limit) => limit.general) ?? limits[0];
  const now = Date.now();
  const title = `${LIMIT_NAMES[provider]} limits`;
  return <Card icon={{ mark: <span className="home-mark" style={{ color: MARK[provider].color }}><RuntimeMark runtime={MARK[provider].runtime} size={15} /></span> }} title={limits.length > 1 ? LIMIT_NAMES[provider] : title} note={limits.length > 1 ? (
    <div className="home-tabs" role="group" aria-label={`${title} shown`}>
      {limits.map((limit) => <button key={limit.windowId} type="button" aria-pressed={limit === shown} data-level={limit.level}
        onClick={() => {
          setPicked(limit.windowId);
          try {
            window.localStorage.setItem(SHOWN + provider, limit.windowId);
          } catch {
            // The choice lasts while the page is open.
          }
        }}>{limit.title} <span>{left(limit)}</span></button>)}
    </div>
  ) : entry?.account ?? undefined}>
    {shown ? <>
      <Figure value={left(shown)} words={`left of ${shown.title === "Week" ? "week" : `${shown.title} limit`}`}
        right={shown.resetsAtMs && shown.resetsAtMs > now ? `Resets ${formatClock(shown.resetsAtMs, now)}` : undefined} />
      <Week provider={provider} limit={shown} />
    </> : <Quiet>{entry?.problem ?? (feed.settled ? `${LIMIT_NAMES[provider]} is not connected.` : "Checking the limits…")}</Quiet>}
  </Card>;
}
